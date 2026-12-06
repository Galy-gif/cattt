import { getNotificationPreferences } from "./preferences";
import type { SqlDriver } from "../storage/driver";
import { type Clock, uuidv7 } from "../ids";
import {
  localDay,
  nextActiveWindow,
  nextLocalTime,
  settings,
} from "../household/attention";

export type NotificationCategory =
  "life" | "companion" | "reminder" | "report" | "system";
export type NotificationCandidate = {
  id: string;
  dedupe_key: string;
  member_id: string;
  conversation_id: string;
  source_kind: string;
  source_id: string;
  source_version: string;
  category: NotificationCategory;
  reason: string;
  payload_json: string;
  not_before: number;
  expires_at: number;
  requires_proactive: number;
  status: string;
  mode: string;
  decision_reason: string | null;
  message_id: string | null;
  created_at: number;
  updated_at: number;
};
export type CandidateInput = {
  key: string;
  member: string;
  conversation: string;
  sourceKind: string;
  sourceId: string;
  version: string;
  category: NotificationCategory;
  reason: string;
  payload?: unknown;
  notBefore: number;
  expiresAt: number;
  requiresProactive: boolean;
};
export function offerNotification(
  db: SqlDriver,
  clock: Clock,
  v: CandidateInput,
) {
  const now = clock.now();
  if (sourceSuppressed(db, v.member, v.sourceKind, v.sourceId)) return null;
  const row = db.queryOne<NotificationCandidate>(
    "SELECT * FROM notification_candidates WHERE dedupe_key=?",
    [v.key],
  );
  if (row) return row;
  // Recipients come from authenticated domain adapters, never from model output.
  const allowed = db.queryOne(
    `SELECT 1 FROM conversations c JOIN members m ON m.id=? AND m.left_at IS NULL
    WHERE c.id=? AND c.status='active' AND (c.kind='group' OR c.owner_member_id=m.id)`,
    [v.member, v.conversation],
  );
  if (!allowed) return null;
  const id = uuidv7(clock);
  db.exec(
    `INSERT INTO notification_candidates(id,dedupe_key,member_id,conversation_id,source_kind,source_id,source_version,category,reason,payload_json,not_before,expires_at,requires_proactive,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      id,
      v.key,
      v.member,
      v.conversation,
      v.sourceKind,
      v.sourceId,
      v.version,
      v.category,
      v.reason,
      JSON.stringify(v.payload ?? {}),
      v.notBefore,
      v.expiresAt,
      Number(v.requiresProactive),
      now,
      now,
    ],
  );
  return db.queryOne<NotificationCandidate>(
    "SELECT * FROM notification_candidates WHERE id=?",
    [id],
  )!;
}
export function cancelCandidate(
  db: SqlDriver,
  now: number,
  id: string,
  reason: string,
) {
  db.exec(
    "UPDATE notification_candidates SET status='cancelled',mode='silent',decision_reason=?,payload_json='{}',updated_at=? WHERE id=?",
    [reason, now, id],
  );
  db.exec("DELETE FROM scheduled_jobs WHERE id=?", ["notification:" + id]);
}
export function cancelSourceNotifications(
  db: SqlDriver,
  now: number,
  kind: string,
  source: string,
  reason: string,
) {
  for (const c of db.query<NotificationCandidate>(
    "SELECT * FROM notification_candidates WHERE source_kind=? AND source_id=? AND status!='cancelled'",
    [kind, source],
  ))
    cancelCandidate(db, now, c.id, reason);
  reconcileDeliveries(db, now);
}
export function candidateReady(
  db: SqlDriver,
  clock: Clock,
  c: NotificationCandidate,
) {
  const now = clock.now();
  if (c.status !== "pending") return false;
  if (c.expires_at <= now) {
    cancelCandidate(db, now, c.id, "expired");
    return false;
  }
  if (c.requires_proactive && !settings(db, c.member_id)?.allow_proactive) {
    cancelCandidate(db, now, c.id, "proactive_disabled");
    return false;
  }
  const at =
    c.category === "reminder"
      ? c.not_before
      : nextActiveWindow(db, c.member_id, Math.max(now, c.not_before));
  if (at > now) {
    deferCandidate(db, now, c.id, at, "active_window");
    return false;
  }
  return true;
}
export function deferCandidate(
  db: SqlDriver,
  now: number,
  id: string,
  at: number,
  reason: string,
) {
  db.exec(
    "UPDATE notification_candidates SET mode='wait',not_before=?,decision_reason=?,updated_at=? WHERE id=? AND status='pending'",
    [at, reason, now, id],
  );
}
export function scheduleCandidate(
  db: SqlDriver,
  now: number,
  id: string,
  at: number,
) {
  db.exec(
    "INSERT OR REPLACE INTO scheduled_jobs VALUES(?,'notification_candidate',?,?,'pending',?,?)",
    ["notification:" + id, at, JSON.stringify({ candidateId: id }), now, now],
  );
}
export function attachNotification(
  db: SqlDriver,
  clock: Clock,
  c: NotificationCandidate,
  message: string,
  route: { kind: string; preview?: string },
  mode = "notify",
) {
  const now = clock.now();
  db.exec(
    "UPDATE notification_candidates SET status='published',message_id=?,mode=?,decision_reason='published',updated_at=? WHERE id=? AND status='pending'",
    [message, mode, now, c.id],
  );
  db.exec("DELETE FROM scheduled_jobs WHERE id=?", ["notification:" + c.id]);
  if (mode === "in_app") return;
  db.exec(
    `INSERT INTO notification_deliveries(id,member_id,message_id,conversation_id,kind,preview,next_at,expires_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(member_id,message_id) DO UPDATE SET expires_at=max(expires_at,excluded.expires_at)`,
    [
      uuidv7(clock),
      c.member_id,
      message,
      c.conversation_id,
      route.kind,
      route.preview ?? "团子有新动态",
      now,
      c.expires_at,
      now,
      now,
    ],
  );
  reconcileDeliveries(db, now);
}
export type NotificationDelivery = {
  id: string;
  member_id: string;
  message_id: string;
  conversation_id: string;
  kind: string;
  preview: string;
  status: string;
  attempts: number;
  next_at: number;
  expires_at: number;
  reserved_at: number | null;
  accepted_at: number | null;
  read_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};
export function deliveryCandidates(db: SqlDriver, d: NotificationDelivery) {
  return db.query<NotificationCandidate>(
    "SELECT * FROM notification_candidates WHERE member_id=? AND message_id=? AND status='published'",
    [d.member_id, d.message_id],
  );
}
export function reconcileDeliveries(db: SqlDriver, now: number) {
  db.exec(
    "UPDATE notification_candidates SET status='cancelled',mode='silent',decision_reason='expired',payload_json='{}',updated_at=? WHERE status='pending' AND expires_at<=?",
    [now, now],
  );
  db.exec(
    "DELETE FROM scheduled_jobs WHERE kind='notification_candidate' AND json_extract(payload_json,'$.candidateId') IN (SELECT id FROM notification_candidates WHERE status='cancelled')",
  );
  db.exec(
    `UPDATE notification_deliveries SET status='cancelled',last_error='no_current_candidate',updated_at=?
    WHERE status IN ('pending','sending') AND NOT EXISTS(SELECT 1 FROM notification_candidates c WHERE c.member_id=notification_deliveries.member_id AND c.message_id=notification_deliveries.message_id AND c.status='published')`,
    [now],
  );
  const at = db.queryOne<{ at: number | null }>(
    "SELECT min(next_at) at FROM notification_deliveries WHERE status IN ('pending','sending')",
  )?.at;
  if (at == null)
    db.exec("DELETE FROM scheduled_jobs WHERE id='notification-delivery'");
  else
    db.exec(
      "INSERT OR REPLACE INTO scheduled_jobs VALUES('notification-delivery','notification_delivery',?,'{}','pending',?,?)",
      [Math.max(now, at), now, now],
    );
}
// Claim/reservation is synchronous. Network delivery happens outside the transaction.
export function claimDeliveries(
  db: SqlDriver,
  clock: Clock,
  foreground: string[],
  valid: (c: NotificationCandidate) => boolean,
) {
  return db.transaction(() => {
    const now = clock.now(),
      claimed: NotificationDelivery[] = [];
    for (const d of db.query<NotificationDelivery>(
      "SELECT * FROM notification_deliveries WHERE status IN ('pending','sending') AND next_at<=? ORDER BY CASE WHEN EXISTS(SELECT 1 FROM notification_candidates c WHERE c.message_id=notification_deliveries.message_id AND c.source_kind='correction') THEN 0 ELSE 1 END,next_at,id LIMIT 40",
      [now],
    )) {
      const all = deliveryCandidates(db, d);
      const live = all.filter((c) => {
        const ok =
          c.expires_at > now &&
          (!c.requires_proactive ||
            !!settings(db, c.member_id)?.allow_proactive) &&
          valid(c);
        if (!ok) cancelCandidate(db, now, c.id, "source_changed");
        return ok;
      });
      const finish = (status: string, reason: string) => {
        db.exec(
          "UPDATE notification_deliveries SET status=?,last_error=?,updated_at=? WHERE id=?",
          [status, reason, now, d.id],
        );
        if (status === "in_app")
          db.exec(
            "UPDATE notification_candidates SET mode='in_app',decision_reason=?,updated_at=? WHERE member_id=? AND message_id=? AND status='published'",
            [reason, now, d.member_id, d.message_id],
          );
      };
      if (d.read_at != null) {
        finish("in_app", "acknowledged");
        continue;
      }
      if (!live.length || d.expires_at <= now) {
        finish("cancelled", "expired_or_invalid");
        continue;
      }
      // Lease recovery counts as another attempt even if the process died before finishDelivery.
      if (d.attempts >= 5) {
        finish("failed", "attempt_limit");
        continue;
      }
      if (foreground.includes(d.member_id)) {
        finish("in_app", "foreground");
        continue;
      }
      const explicit = live.some((c) => c.category === "reminder");
      const prefs = getNotificationPreferences(db, d.member_id);
      if (!prefs.pushEnabled) {
        finish("in_app", "push_disabled");
        continue;
      }
      let at = explicit ? now : nextActiveWindow(db, d.member_id, now);
      if (!explicit && d.reserved_at == null) {
        // Count one reservation per recipient/message, excluding explicitly requested reminders.
        const prior = db.query<{ reserved_at: number; category: string }>(
          `SELECT d.reserved_at,(SELECT c.category FROM notification_candidates c WHERE c.message_id=d.message_id AND c.member_id=d.member_id LIMIT 1) category
          FROM notification_deliveries d WHERE d.member_id=? AND d.id!=? AND d.reserved_at IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM notification_candidates c WHERE c.message_id=d.message_id AND c.member_id=d.member_id AND c.category='reminder')`,
          [d.member_id, d.id],
        );
        const companion = live.every((c) => c.category === "companion");
        const reduced = live.some((c) =>
          db.queryOne(
            "SELECT 1 FROM notification_category_preferences WHERE member_id=? AND category=? AND reduced=1",
            [d.member_id, preferenceCategory(db, c)],
          ),
        );
        const cooldown =
          Math.max(
            prefs.minIntervalMinutes,
            companion ? prefs.companionIntervalMinutes : 0,
            reduced ? 1440 : 0,
          ) * 60000;
        if (prior.length)
          at = Math.max(
            at,
            Math.max(...prior.map((x) => x.reserved_at)) + cooldown,
          );
        const day = localDay({ db, memberId: d.member_id, now }).day;
        const today = prior.filter(
          (x) =>
            localDay({ db, memberId: d.member_id, now: x.reserved_at }).day ===
            day,
        );
        if (
          today.length >= prefs.dailyLimit ||
          (companion &&
            today.filter((x) => x.category === "companion").length >=
              prefs.companionDailyLimit)
        ) {
          finish("in_app", "daily_budget");
          continue;
        }
        at = nextActiveWindow(db, d.member_id, at);
      }
      if (at >= d.expires_at) {
        finish("in_app", "no_useful_push_window");
        continue;
      }
      if (at > now) {
        db.exec(
          "UPDATE notification_deliveries SET status='pending',next_at=?,last_error='wait_window',updated_at=? WHERE id=?",
          [at, now, d.id],
        );
        continue;
      }
      db.exec(
        "UPDATE notification_deliveries SET status='sending',attempts=attempts+1,reserved_at=coalesce(reserved_at,?),next_at=?,updated_at=? WHERE id=?",
        [now, now + 60000, now, d.id],
      );
      if (d.reserved_at == null && !explicit)
        db.exec(
          "INSERT INTO attention_daily(member_id,day,pushes) VALUES(?,?,1) ON CONFLICT(member_id,day) DO UPDATE SET pushes=pushes+1",
          [d.member_id, localDay({ db, memberId: d.member_id, now }).day],
        );
      claimed.push(
        db.queryOne<NotificationDelivery>(
          "SELECT * FROM notification_deliveries WHERE id=?",
          [d.id],
        )!,
      );
    }
    reconcileDeliveries(db, now);
    return claimed;
  });
}
export function finishDelivery(
  db: SqlDriver,
  clock: Clock,
  id: string,
  attempt: number,
  outcome: "accepted" | "retry" | "unavailable" | "cancelled",
) {
  const d = db.queryOne<NotificationDelivery>(
    "SELECT * FROM notification_deliveries WHERE id=? AND status='sending' AND attempts=?",
    [id, attempt],
  );
  if (!d) return;
  const now = clock.now(),
    next = now + Math.min(30 * 60000, 30000 * 2 ** (attempt - 1));
  const status =
    outcome === "retry" && attempt < 5 && next < d.expires_at
      ? "pending"
      : outcome === "retry"
        ? "failed"
        : outcome;
  db.exec(
    "UPDATE notification_deliveries SET status=?,next_at=?,accepted_at=?,last_error=?,updated_at=? WHERE id=?",
    [status, next, outcome === "accepted" ? now : null, outcome, now, id],
  );
  reconcileDeliveries(db, now);
}
export function forgetMemberNotifications(db: SqlDriver, member: string) {
  db.exec(
    "DELETE FROM scheduled_jobs WHERE kind='message_review' AND json_extract(payload_json,'$.member')=?",
    [member],
  );
  db.exec(
    "DELETE FROM scheduled_jobs WHERE id IN (SELECT 'notification:'||id FROM notification_candidates WHERE member_id=?)",
    [member],
  );
  db.exec("DELETE FROM notification_candidates WHERE member_id=?", [member]);
  db.exec(
    "DELETE FROM notification_device_receipts WHERE delivery_id IN (SELECT id FROM notification_deliveries WHERE member_id=?)",
    [member],
  );
  db.exec("DELETE FROM notification_deliveries WHERE member_id=?", [member]);
  for (const table of [
    "notification_preferences",
    "message_feedback",
    "notification_suppressions",
    "notification_category_preferences",
    "message_correction_audit",
  ])
    db.exec(`DELETE FROM ${table} WHERE member_id=?`, [member]);
}

export function preferenceCategory(db: SqlDriver, c: NotificationCandidate) {
  if (c.source_kind === "life")
    return (
      "life:" +
      (db.queryOne<{ category: string }>(
        "SELECT category FROM life_items WHERE id=? AND member_id=?",
        [c.source_id, c.member_id],
      )?.category ?? "other")
    );
  return c.category;
}

export function sourceTicket(
  db: SqlDriver,
  kind: string,
  id: string,
): string | null {
  if (kind === "ticket_status") return id;
  if (kind === "workflow" || kind === "question")
    return (
      db.queryOne<{ ticket_id: string }>(
        "SELECT ticket_id FROM ticket_runs WHERE run_id=?",
        [id],
      )?.ticket_id ?? null
    );
  return null;
}
export function sourceSuppressed(
  db: SqlDriver,
  member: string,
  kind: string,
  id: string,
) {
  if (
    db.queryOne(
      "SELECT 1 FROM notification_suppressions WHERE member_id=? AND source_kind=? AND source_id=?",
      [member, kind, id],
    )
  )
    return true;
  const ticket = sourceTicket(db, kind, id);
  return (
    !!ticket &&
    !!db.queryOne(
      "SELECT 1 FROM notification_suppressions WHERE member_id=? AND source_kind='ticket' AND source_id=?",
      [member, ticket],
    )
  );
}
