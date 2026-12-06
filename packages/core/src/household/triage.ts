import { getNotificationPreferences } from "../notifications/preferences";
import {
  offerNotification,
  attachNotification,
  candidateReady,
  cancelCandidate,
  scheduleCandidate,
  type NotificationCandidate,
} from "../notifications/store";
import { activeMembers } from "../storage/members";
import { getSoul } from "../storage/soul-state";
import { visibleMemories } from "../storage/memories";
import { diaryGate } from "../context/visibility";
import { effectiveBoundaries, blocked } from "../memory/recall";
import { profileCard } from "../memory/profile-cards";
import { z } from "zod";
import { uuidv7, type Clock } from "../ids";
import type { SqlDriver } from "../storage/driver";
import { createTicket } from "../storage/tickets";
import {
  allowSpeak,
  countSpeak,
  settings,
  nextActiveWindow,
  localDay,
  scheduleCheckin,
} from "./attention";
import { publishProactive, readSource } from "./publication";

type InboxEvent = {
  memberId: string;
  source: "partner_action" | "daily_checkin" | "diary_shared";
  dedupeKey: string;
  payload: Record<string, unknown>;
};
export function recordPartnerAction(
  db: SqlDriver,
  clock: Clock,
  input: Omit<InboxEvent, "source">,
) {
  recordInboxEvent(db, clock, { ...input, source: "partner_action" });
}
export function recordInboxEvent(
  db: SqlDriver,
  clock: Clock,
  input: InboxEvent,
) {
  return db.transaction(() => {
    const now = clock.now();
    const pending = allowSpeak({ db, now, memberId: input.memberId });
    const row = db.queryOne<{ id: string }>(
      `INSERT OR IGNORE INTO agent_events(id,source,dedupe_key,member_id,payload_json,status,created_at)
      VALUES(?,?,?,?,?,?,?) RETURNING id`,
      [
        uuidv7(clock),
        input.source,
        input.dedupeKey,
        input.memberId,
        JSON.stringify(input.payload),
        pending ? "pending" : "dropped",
        now,
      ],
    );
    if (row && pending)
      wakeTriage(
        db,
        clock,
        Math.max(
          now + 60000,
          nextActiveWindow(db, input.memberId, now),
          nextActiveWindow(db, input.memberId, now + 60000),
        ),
      );
  });
}
function wakeTriage(db: SqlDriver, clock: Clock, at: number) {
  const now = clock.now();
  db.exec(
    `INSERT INTO scheduled_jobs VALUES('triage','triage_debounce',?,?,'pending',?,?)
      ON CONFLICT(id) DO UPDATE SET run_at=CASE WHEN status='pending' THEN min(run_at,excluded.run_at) ELSE excluded.run_at END,
      payload_json=CASE WHEN status='pending' THEN payload_json ELSE excluded.payload_json END,
      created_at=CASE WHEN status='pending' THEN created_at ELSE excluded.created_at END,status='pending',updated_at=excluded.updated_at`,
    [at, JSON.stringify({ runId: uuidv7(clock) }), now, now],
  );
}
export function stillRelevant(db: SqlDriver, e: EventRow) {
  if (!settings(db, e.member_id)?.allow_proactive) return false;
  const payload = JSON.parse(e.payload_json);
  return (
    payload.type !== "diary" ||
    !!db.queryOne(
      "SELECT 1 FROM diaries WHERE id=? AND rev=? AND cat_allowed=1 AND deleted_at IS NULL",
      [payload.id, payload.rev],
    )
  );
}
export function triageInput(db: SqlDriver, batchId: string) {
  return batchEvents(db, batchId).filter(
    (e) => e.status === "processing" && stillRelevant(db, e),
  );
}
export function recordForPartner(
  db: SqlDriver,
  clock: Clock,
  actor: string,
  dedupeKey: string,
  payload: Record<string, unknown>,
) {
  const partner = db.queryOne<{ id: string }>(
    "SELECT id FROM members WHERE left_at IS NULL AND id!=?",
    [actor],
  );
  if (partner)
    recordPartnerAction(db, clock, {
      memberId: partner.id,
      dedupeKey,
      payload: { ...payload, actor },
    });
}
type EventRow = {
  id: string;
  member_id: string;
  created_at: number;
  source: string;
  payload_json: string;
  status: string;
};
export function batchEvents(db: SqlDriver, batchId: string) {
  return db.query<EventRow>(
    "SELECT id,source,member_id,created_at,payload_json,status FROM agent_events WHERE batch_id=? ORDER BY created_at,id",
    [batchId],
  );
}
export function claimTriage(db: SqlDriver, clock: Clock, batchId: string) {
  return db.transaction(() => {
    const now = clock.now();
    db.exec(
      "UPDATE agent_events SET status='pending',batch_id=NULL,processed_at=NULL WHERE status='processing' AND processed_at<?",
      [now - 600000],
    );
    if (!batchEvents(db, batchId).length) {
      for (const { member_id } of db.query<{ member_id: string }>(
        "SELECT DISTINCT member_id FROM agent_events WHERE status='pending'",
      )) {
        if (nextActiveWindow(db, member_id, now) === now)
          db.exec(
            "UPDATE agent_events SET batch_id=?,status='processing',processed_at=? WHERE status='pending' AND member_id=?",
            [batchId, now, member_id],
          );
      }
      if (batchEvents(db, batchId).length) wakeTriage(db, clock, now + 600001);
    }
    return batchEvents(db, batchId);
  });
}
const decisionsSchema = z.array(
  z.object({
    eventId: z.string(),
    decision: z.enum(["ignore", "speak", "ticket"]),
    reason: z.string(),
    draft: z.string().trim().min(1).max(4000).optional(),
    ticketSpec: z
      .object({ content: z.string().trim().min(1).max(4000) })
      .optional(),
  }),
);
export function applyTriage(
  db: SqlDriver,
  clock: Clock,
  batchId: string,
  raw: unknown,
  evidence: Record<string, EvidenceStamp[]> = {},
) {
  const decisions = new Map(parseTriage(raw).map((d) => [d.eventId, d]));
  return db.transaction(() => {
    const published: { memberId: string; id: string }[] = [];
    for (const e of batchEvents(db, batchId)) {
      if (e.status !== "processing") continue;
      const now = clock.now(),
        memberId = e.member_id;
      if (
        nextActiveWindow(db, memberId, now) > now &&
        now - e.created_at < 86400000 &&
        stillRelevant(db, e)
      ) {
        db.exec(
          "UPDATE agent_events SET status='pending',batch_id=NULL,processed_at=NULL WHERE id=?",
          [e.id],
        );
        continue;
      }
      const d = decisions.get(e.id) ?? {
        eventId: e.id,
        decision: "ignore",
        reason: "没有有效研判",
      };
      db.exec(
        "UPDATE agent_events SET decision_json=?,status='done',processed_at=? WHERE id=?",
        [JSON.stringify(d), now, e.id],
      );
      if (
        d.decision === "ignore" ||
        now - e.created_at >= 86400000 ||
        !stillRelevant(db, e)
      )
        continue;
      const target = db.queryOne<{ id: string }>(
        "SELECT id FROM conversations WHERE owner_member_id=? AND status='active'",
        [memberId],
      );
      if (!target) continue;
      if (d.decision === "ticket" && d.ticketSpec) {
        const { id } = createTicket(db, clock, memberId, {
          kind: "delegation",
          target: target.id,
          content: d.ticketSpec.content,
        });
        db.exec(
          "UPDATE tickets SET spec_json=json_set(spec_json,'$.origin','triage') WHERE id=?",
          [id],
        );
      }
      if (
        d.decision === "speak" &&
        d.draft &&
        allowSpeak({ db, now, memberId })
      ) {
        const candidate = offerNotification(db, clock, {
          key: `speak:${e.id}`,
          member: memberId,
          conversation: target.id,
          sourceKind: "speak",
          sourceId: e.id,
          version: String(e.created_at),
          category: "companion",
          reason: d.reason,
          payload: {
            content: d.draft,
            eventId: e.id,
            evidence: evidence[e.id] ?? captureTriageEvidence(db, clock, e.id),
          },
          notBefore: now,
          expiresAt: e.created_at + 86400000,
          requiresProactive: true,
        });
        if (candidate) {
          const output = publishSpeakCandidate(db, clock, candidate.id);
          if (output) published.push(output);
        }
      }
    }
    reconcileTriage(db, clock);
    return published;
  });
}

export function reconcileTriage(db: SqlDriver, clock: Clock) {
  const now = clock.now();
  let at = Infinity;
  for (const e of db.query<{ member_id: string; first: number }>(
    "SELECT member_id,min(created_at) first FROM agent_events WHERE status='pending' GROUP BY member_id",
  )) {
    at = Math.min(
      at,
      Math.max(
        nextActiveWindow(db, e.member_id, now),
        nextActiveWindow(db, e.member_id, Math.max(now, e.first + 60000)),
      ),
    );
  }
  const recovery = db.queryOne<{ at: number | null }>(
    "SELECT min(processed_at)+600001 at FROM agent_events WHERE status='processing'",
  )?.at;
  if (recovery != null) at = Math.min(at, recovery);
  if (!Number.isFinite(at))
    db.exec("DELETE FROM scheduled_jobs WHERE id='triage'");
  else {
    wakeTriage(db, clock, at);
    db.exec("UPDATE scheduled_jobs SET run_at=? WHERE id='triage'", [at]);
  }
}
export function fireCheckin(db: SqlDriver, clock: Clock, memberId: string) {
  db.transaction(() => {
    const now = clock.now();
    if (settings(db, memberId)?.allow_proactive)
      recordInboxEvent(db, clock, {
        memberId,
        source: "daily_checkin",
        dedupeKey:
          "checkin:" + memberId + ":" + localDay({ db, memberId, now }).day,
        payload: {},
      });
    scheduleCheckin(db, memberId, now, true);
  });
}

export function buildTriageContext(
  db: SqlDriver,
  clock: Clock,
  batchId: string,
  recipient?: string,
) {
  const now = clock.now();
  const members = activeMembers(db);
  return triageInput(db, batchId)
    .filter((e) => !recipient || e.member_id === recipient)
    .map((e) => {
      const memberId = e.member_id;
      const view = { scope: "dm" as const, viewerMemberId: memberId };
      const tz = settings(db, memberId)?.tz ?? "Asia/Shanghai";
      const hour = localDay({ db, memberId, now }).hour;
      const topics = effectiveBoundaries(db, view, now);
      const partner = members.find((m) => m.id !== memberId)?.nickname;
      const payload = JSON.parse(e.payload_json);
      const messages = db.query<{
        created_at: number;
        content: string;
        sender_kind: string;
      }>(
        "SELECT m.created_at,m.content,m.sender_kind FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.owner_member_id=? AND c.kind='dm' AND m.status IN ('sent','done') ORDER BY m.created_at DESC,m.rowid DESC LIMIT 4",
        [memberId],
      );
      const time = (t: number) =>
        new Date(t).toLocaleString("zh-CN", { timeZone: tz });
      let summary: string;
      const actions: Record<string, string> = {
        pet: "摸了摸团子",
        pour_water: "给团子添了水",
        invite_seat: "邀请团子来坐",
        set_weather: "调了院子的天气",
        diary: "刚给团子写了一篇日记",
      };
      if (e.source === "diary_shared") {
        const gate = diaryGate(view);
        const diary = db.queryOne<{ content: string }>(
          `SELECT d.content FROM diaries d WHERE d.id=? AND d.rev=? AND ${gate.sql}`,
          [payload.id, payload.rev, ...gate.args],
        );
        summary = "本人给团子分享了日记";
        if (diary && !blocked(diary.content, topics))
          summary += "：" + diary.content.slice(0, 300);
      } else if (e.source === "daily_checkin") summary = "白天来院子看看";
      else
        summary = (partner ?? "伴侣") + (actions[payload.type] ?? "刚来过院子");
      return {
        memberId,
        eventId: e.id,
        nickname: members.find((m) => m.id === memberId)?.nickname,
        partner,
        localTime: time(now),
        period: hour < 12 ? "上午" : hour < 18 ? "下午" : "傍晚",
        profile: profileCard(db, view, now),
        topics,
        summary,
        messages: messages
          .filter((m) => !blocked(m.content, topics))
          .map((m) => ({
            time: time(m.created_at),
            sender: m.sender_kind,
            summary: m.content.slice(0, 120),
          })),
        ...(e.source === "daily_checkin"
          ? {
              hoursSinceChat: messages[0]
                ? Math.floor((now - messages[0].created_at) / 3600000)
                : null,
              yard: getSoul(db, "yard_intent"),
              memories: visibleMemories(db, view, now)
                .filter(
                  (m) =>
                    m.kind !== "boundary" &&
                    !blocked(m.content + m.search_terms + m.predicate, topics),
                )
                .sort(
                  (a, b) =>
                    (a.valid_until ?? Infinity) - (b.valid_until ?? Infinity) ||
                    b.updated_at - a.updated_at,
                )
                .slice(0, 5)
                .map((m) => m.content.slice(0, 120)),
            }
          : {}),
      };
    });
}

export function parseTriage(raw: unknown) {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(
        raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"),
      );
    } catch {
      raw = null;
    }
  }
  return decisionsSchema.safeParse(raw).data ?? [];
}

export function speakCandidateCurrent(
  db: SqlDriver,
  clock: Clock,
  c: NotificationCandidate,
) {
  const e = db.queryOne<EventRow>(
    "SELECT * FROM agent_events WHERE id=? AND member_id=?",
    [c.source_id, c.member_id],
  );
  return (
    !!e &&
    String(e.created_at) === c.source_version &&
    stillRelevant(db, e) &&
    clock.now() < c.expires_at &&
    (JSON.parse(c.payload_json).evidence ?? []).every(
      (stamp: EvidenceStamp) => {
        const row = readSource(
          db,
          { scope: "dm", viewerMemberId: c.member_id },
          stamp,
          clock.now(),
          false,
        );
        if (!row) return false;
        if (stamp.type === "message")
          return (
            db.queryOne<{ updated_at: number }>(
              "SELECT updated_at FROM messages WHERE id=?",
              [stamp.id],
            )?.updated_at === stamp.rev
          );
        return true;
      },
    )
  );
}
export function publishSpeakCandidate(db: SqlDriver, clock: Clock, id: string) {
  return db.transaction(() => {
    const c = db.queryOne<NotificationCandidate>(
      "SELECT * FROM notification_candidates WHERE id=?",
      [id],
    );
    if (!c || c.status !== "pending") return;
    if (!speakCandidateCurrent(db, clock, c)) {
      cancelCandidate(db, clock.now(), id, "source_invalid");
      return;
    }
    if (!candidateReady(db, clock, c)) {
      const fresh = db.queryOne<NotificationCandidate>(
        "SELECT * FROM notification_candidates WHERE id=?",
        [id],
      )!;
      if (fresh.status === "pending")
        scheduleCandidate(db, clock.now(), id, fresh.not_before);
      return;
    }
    // Avoid a stream of companion messages even when no OS push is sent.
    const last = db.queryOne<{ at: number | null }>(
      "SELECT max(updated_at) at FROM notification_candidates WHERE member_id=? AND category='companion' AND status='published'",
      [c.member_id],
    )?.at;
    const reduced = !!db.queryOne(
      "SELECT 1 FROM notification_category_preferences WHERE member_id=? AND category='companion' AND reduced=1",
      [c.member_id],
    );
    const interval =
      Math.max(
        getNotificationPreferences(db, c.member_id).companionIntervalMinutes,
        reduced ? 1440 : 0,
      ) * 60000;
    if (last != null && last + interval > clock.now()) {
      const at = nextActiveWindow(db, c.member_id, last + interval);
      if (at >= c.expires_at) {
        cancelCandidate(db, clock.now(), id, "companion_cooldown");
        return;
      }
      db.exec(
        "UPDATE notification_candidates SET not_before=?,mode='wait',decision_reason='companion_cooldown' WHERE id=?",
        [at, id],
      );
      scheduleCandidate(db, clock.now(), id, at);
      return;
    }
    const content = JSON.parse(c.payload_json).content;
    const message = publishProactive(
      db,
      clock,
      c.member_id,
      c.conversation_id,
      content,
    );
    if (!message) {
      cancelCandidate(db, clock.now(), id, "publication_denied");
      return;
    }
    attachNotification(db, clock, c, message, {
      kind: "proactive",
      preview: "团子在小院里给你留了句话",
    });
    countSpeak({ db, now: clock.now(), memberId: c.member_id });
    return { memberId: c.member_id, id: message };
  });
}

export type EvidenceStamp = {
  type: "memory" | "message" | "diary";
  id: string;
  rev: number;
};
export function captureTriageEvidence(
  db: SqlDriver,
  clock: Clock,
  eventId: string,
): EvidenceStamp[] {
  const e = db.queryOne<EventRow>("SELECT * FROM agent_events WHERE id=?", [
    eventId,
  ]);
  if (!e) return [];
  const view = { scope: "dm" as const, viewerMemberId: e.member_id };
  const refs: EvidenceStamp[] = visibleMemories(db, view, clock.now()).map(
    (m) => ({ type: "memory", id: m.id, rev: m.updated_at }),
  );
  for (const m of db.query<{ id: string; updated_at: number }>(
    "SELECT m.id,m.updated_at FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.kind='dm' AND c.owner_member_id=? AND m.status='done' ORDER BY m.created_at DESC,m.rowid DESC LIMIT 4",
    [e.member_id],
  ))
    refs.push({ type: "message", id: m.id, rev: m.updated_at });
  const payload = JSON.parse(e.payload_json);
  if (e.source === "diary_shared" && payload.id)
    refs.push({ type: "diary", id: payload.id, rev: payload.rev });
  return refs;
}
