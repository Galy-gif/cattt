import { markItemMessages } from "../notifications/message-state";
import { completeMessageCorrection } from "../notifications/feedback";
import { z } from "zod";
import {
  offerNotification,
  attachNotification,
  cancelSourceNotifications,
  forgetMemberNotifications,
  type NotificationCandidate,
} from "../notifications/store";
import { assertViewer } from "../context/visibility";
import { type Clock, uuidv7 } from "../ids";
import type { SqlDriver } from "../storage/driver";
import { indexed } from "../memory/tokenizer";
import { insertMessage } from "../storage/messages";
import { appendEvent } from "../sync";
import { DomainError } from "../types";
import { nextActiveWindow, settings } from "../household/attention";
import { blocked, effectiveBoundaries } from "../memory/recall";
import {
  connectLife,
  lifeAction,
  lifeDocument,
  lifeScope,
  type LifeConnection,
  type LifeItem,
} from "./types";

export function lifeConnection(db: SqlDriver, member: string, id: string) {
  assertViewer(db, { viewerMemberId: member, scope: "dm" });
  const c = db.queryOne<LifeConnection>(
    "SELECT * FROM life_connections WHERE id=? AND member_id=?",
    [id, member],
  );
  if (!c) throw new DomainError("forbidden");
  return c;
}
export function lifeOverview(db: SqlDriver, member: string) {
  assertViewer(db, { viewerMemberId: member, scope: "dm" });
  return {
    connections: db
      .query<LifeConnection>(
        "SELECT * FROM life_connections WHERE member_id=? ORDER BY provider",
        [member],
      )
      .map((c) => ({
        id: c.id,
        provider: c.provider,
        scope: lifeScope.parse(JSON.parse(c.scope_json)),
        status: c.status,
        lastSyncedAt: c.last_synced_at,
        lastError: c.last_error,
      })),
    items: db
      .query<LifeItem & { url: string }>(
        `SELECT i.*,d.url FROM life_items i JOIN life_documents d ON d.id=i.document_id
      JOIN life_connections c ON c.id=i.connection_id WHERE i.member_id=? AND c.status!='disconnected'
      ORDER BY CASE WHEN i.local_status IS NULL AND i.status='open' THEN 0 ELSE 1 END,i.due_at,i.id LIMIT 100`,
        [member],
      )
      .map((i) => ({
        id: i.id,
        title: i.title,
        details: i.details,
        category: i.category,
        dueAt: i.due_at,
        dateOnly: !!i.date_only,
        status:
          (i.local_status === "needs_review"
            ? "needs_correction"
            : i.local_status) ??
          (i.source_state !== "available"
            ? "source_unavailable"
            : hasDateConflict(db, i)
              ? "needs_review"
              : i.status),
        sourceURL: i.url,
        evidence: i.evidence,
        connectionId: i.connection_id,
        acknowledged: i.acknowledged_revision === i.revision,
        snoozeUntil: i.snooze_until,
        nextReminderAt:
          db.queryOne<{ run_at: number }>(
            "SELECT run_at FROM scheduled_jobs WHERE id=? AND status='pending'",
            ["life-item:" + i.id],
          )?.run_at ?? null,
        subjectId: i.subject_id,
        relatedMessages: db.query(
          "SELECT DISTINCT message_id FROM notification_candidates WHERE member_id=? AND source_kind='life' AND source_id=? AND message_id IS NOT NULL",
          [member, i.id],
        ),
      })),
  };
}
export function scheduleLifeSync(
  db: SqlDriver,
  c: LifeConnection,
  now: number,
  at = now,
) {
  db.exec(
    "INSERT OR REPLACE INTO scheduled_jobs VALUES(?,'life_sync',?,?,'pending',?,?)",
    [
      `life-sync:${c.id}`,
      at,
      JSON.stringify({
        connectionId: c.id,
        memberId: c.member_id,
        generation: c.generation,
      }),
      now,
      now,
    ],
  );
}
export function beginLifeConnection(
  db: SqlDriver,
  clock: Clock,
  member: string,
  raw: unknown,
) {
  const input = connectLife.parse(raw);
  return db.transaction(() => {
    assertViewer(db, { viewerMemberId: member, scope: "dm" });
    const prior = db.queryOne<LifeConnection>(
      "SELECT * FROM life_connections WHERE member_id=? AND provider=?",
      [member, input.provider],
    );
    if (prior?.credentials_json && prior.status !== "disconnected")
      throw new DomainError("conflict");
    if (prior) disconnectLife(db, clock, member, prior.id);
    const id = prior?.id ?? uuidv7(clock),
      now = clock.now();
    db.exec(
      `INSERT INTO life_connections(id,member_id,provider,scope_json,status,created_at,updated_at)
      VALUES(?,?,?,?,'connecting',?,?) ON CONFLICT(id) DO UPDATE SET scope_json=excluded.scope_json,status='connecting',last_error=NULL,updated_at=excluded.updated_at`,
      [id, member, input.provider, JSON.stringify(input.scope), now, now],
    );
    return lifeConnection(db, member, id);
  });
}
function hasDateConflict(db: SqlDriver, item: LifeItem) {
  return (
    item.status === "open" &&
    !!db.queryOne(
      "SELECT 1 FROM life_items WHERE member_id=? AND source_key=? AND id!=? AND status='open' AND source_state='available' AND local_status IS NULL AND due_at IS NOT ?",
      [item.member_id, item.source_key, item.id, item.due_at],
    )
  );
}
function reminderContent(parts: { text: string }[]) {
  return `替你惦记一下：\n${parts.map((p) => p.text).join("\n")}\n处理好了可以告诉我，或在「替我惦记」里标记已处理。`;
}
function withdrawLifeMessages(
  db: SqlDriver,
  now: number,
  itemId: string,
  member: string,
  pendingOnly = false,
) {
  const messages = db.query<{
    id: string;
    conversation_id: string;
    meta_json: string;
  }>(
    "SELECT id,conversation_id,meta_json FROM messages WHERE EXISTS (SELECT 1 FROM json_each(json_extract(meta_json,'$.lifeItems')) WHERE value=?)",
    [itemId],
  );
  for (const m of messages) {
    if (
      pendingOnly &&
      !db.queryOne(
        "SELECT 1 FROM notification_deliveries WHERE message_id=? AND member_id=? AND status IN ('pending','sending')",
        [m.id, member],
      )
    )
      continue;
    const meta = JSON.parse(m.meta_json);
    const parts: { id: string; text: string }[] = (meta.lifeParts ?? []).filter(
      (p: { id: string }) => p.id !== itemId,
    );
    db.exec("DELETE FROM messages_fts WHERE message_id=?", [m.id]);
    if (parts.length) {
      const content = reminderContent(parts);
      db.exec(
        "UPDATE messages SET content=?,visible_len=?,meta_json=?,updated_at=? WHERE id=?",
        [
          content,
          content.length,
          JSON.stringify({
            lifeItems: parts.map((p) => p.id),
            lifeParts: parts,
          }),
          now,
          m.id,
        ],
      );
      db.exec("INSERT INTO messages_fts VALUES(?,?,?)", [
        m.id,
        m.conversation_id,
        indexed(content),
      ]);
      appendEvent(db, now, "message", m.id, member);
    } else {
      db.exec("DELETE FROM message_feedback WHERE message_id=?", [m.id]);
      db.exec(
        "DELETE FROM message_correction_audit WHERE message_id=? OR item_id=?",
        [m.id, itemId],
      );
      cancelSourceNotifications(
        db,
        now,
        "correction",
        m.id,
        "source_unavailable",
      );
      db.exec(
        "UPDATE messages SET content='',visible_len=0,status='cancelled',meta_json='{}',updated_at=? WHERE id=?",
        [now, m.id],
      );
      appendEvent(db, now, "message", m.id, member, "delete");
    }
  }
}
export function disconnectLife(
  db: SqlDriver,
  clock: Clock,
  member: string,
  id: string,
) {
  return db.transaction(() => {
    lifeConnection(db, member, id);
    for (const item of db.query<LifeItem>(
      "SELECT * FROM life_items WHERE connection_id=?",
      [id],
    )) {
      cancelSourceNotifications(
        db,
        clock.now(),
        "life",
        item.id,
        "disconnected",
      );
      withdrawLifeMessages(db, clock.now(), item.id, member);
      db.exec("DELETE FROM scheduled_jobs WHERE id=?", [
        `life-item:${item.id}`,
      ]);
    }
    db.exec("DELETE FROM life_items WHERE connection_id=?", [id]);
    db.exec("DELETE FROM life_documents WHERE connection_id=?", [id]);
    db.exec("DELETE FROM life_oauth WHERE connection_id=?", [id]);
    db.exec("DELETE FROM scheduled_jobs WHERE id=?", [`life-sync:${id}`]);
    db.exec(
      "UPDATE life_connections SET status='disconnected',credentials_json=NULL,generation=generation+1,last_synced_at=NULL,last_error=NULL,updated_at=? WHERE id=?",
      [clock.now(), id],
    );
  });
}
export function removeLifeMember(db: SqlDriver, clock: Clock, member: string) {
  forgetMemberNotifications(db, member);
  for (const c of db.query<LifeConnection>(
    "SELECT * FROM life_connections WHERE member_id=?",
    [member],
  ))
    disconnectLife(db, clock, member, c.id);
  db.exec("DELETE FROM life_connections WHERE member_id=?", [member]);
}
function scheduleItem(
  db: SqlDriver,
  clock: Clock,
  item: LifeItem,
  at?: number,
  requested = false,
) {
  if (item.snooze_until && item.snooze_until > clock.now()) {
    at = item.snooze_until;
    requested = true;
  }
  const prior = db.queryOne<{ run_at: number; payload_json: string }>(
    "SELECT run_at,payload_json FROM scheduled_jobs WHERE id=?",
    [`life-item:${item.id}`],
  );
  const priorPayload = prior ? JSON.parse(prior.payload_json) : null;
  if (
    at === undefined &&
    prior &&
    priorPayload?.requested &&
    priorPayload.revision === item.revision
  ) {
    at = prior.run_at;
    requested = true;
  }
  db.exec("DELETE FROM scheduled_jobs WHERE id=?", [`life-item:${item.id}`]);
  if (
    (item.status !== "open" && item.change_reason !== "cancelled") ||
    item.source_state !== "available" ||
    item.local_status ||
    !item.due_at ||
    item.due_at <= clock.now() ||
    item.notified_revision === item.revision
  )
    return;
  let earliest = Math.max(
    clock.now(),
    at ?? (item.change_reason ? clock.now() : item.due_at - 86400000),
  );
  if (
    !requested &&
    db.queryOne(
      "SELECT 1 FROM notification_category_preferences WHERE member_id=? AND category=? AND reduced=1",
      [item.member_id, "life:" + item.category],
    )
  ) {
    const prior = db.queryOne<{ at: number | null }>(
      "SELECT max(c.updated_at) at FROM notification_candidates c JOIN life_items i ON i.id=c.source_id WHERE c.member_id=? AND c.source_kind='life' AND c.category!='reminder' AND c.message_id IS NOT NULL AND i.category=?",
      [item.member_id, item.category],
    )?.at;
    if (prior != null) earliest = Math.max(earliest, prior + 86400000);
  }
  const due = requested
    ? earliest
    : nextActiveWindow(db, item.member_id, earliest);
  if (due >= item.due_at) return;
  const conversation = db.queryOne<{ id: string }>(
    "SELECT id FROM conversations WHERE owner_member_id=? AND kind='dm' AND status='active'",
    [item.member_id],
  );
  if (!conversation) return;
  const reason = requested
    ? "requested"
    : (item.change_reason ?? "preparation_window");
  const candidate = offerNotification(db, clock, {
    key: `life:${item.id}:${item.revision}:${item.reminder_generation}:${reason}`,
    member: item.member_id,
    conversation: conversation.id,
    sourceKind: "life",
    sourceId: item.id,
    version: String(item.revision),
    category: requested ? "reminder" : "life",
    reason,
    notBefore: due,
    expiresAt: item.due_at,
    requiresProactive: !requested,
    payload: {
      subjectId: item.subject_id,
      revision: item.revision,
      requested,
      reason,
      generation: item.reminder_generation,
    },
  });
  if (!candidate || candidate.status !== "pending") return;
  db.exec(
    "UPDATE notification_candidates SET not_before=?,mode='wait',updated_at=? WHERE id=?",
    [due, clock.now(), candidate.id],
  );
  db.exec(
    "INSERT INTO scheduled_jobs VALUES(?,'life_reminder',?,?,'pending',?,?)",
    [
      `life-item:${item.id}`,
      due,
      JSON.stringify({
        itemId: item.id,
        memberId: item.member_id,
        revision: item.revision,
        requested,
        candidateId: candidate.id,
      }),
      clock.now(),
      clock.now(),
    ],
  );
}
export function ingestLifeDocuments(
  db: SqlDriver,
  clock: Clock,
  snapshot: LifeConnection,
  raw: unknown[],
) {
  const docs = raw.map((d) => lifeDocument.parse(d));
  return db.transaction(() => {
    const c = lifeConnection(db, snapshot.member_id, snapshot.id);
    if (
      c.generation !== snapshot.generation ||
      !["active", "error"].includes(c.status)
    )
      return false;
    const now = clock.now();
    const corrections = new Map<string, boolean>();
    for (const doc of docs) {
      const prior = db.queryOne<{ id: string; version: string }>(
        "SELECT * FROM life_documents WHERE connection_id=? AND external_id=?",
        [c.id, doc.externalId],
      );
      const id = prior?.id ?? uuidv7(clock);
      db.exec(
        `INSERT INTO life_documents(id,connection_id,external_id,title,body,url,version,observed_at,extraction_version) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body,url=excluded.url,version=excluded.version,observed_at=excluded.observed_at,extraction_version=excluded.extraction_version`,
        [
          id,
          c.id,
          doc.externalId,
          doc.deleted ? "" : doc.title,
          doc.deleted ? "" : doc.body,
          doc.url,
          doc.version,
          now,
          doc.extractionVersion,
        ],
      );
      const candidates = doc.deleted
        ? []
        : doc.candidates.filter((candidate) =>
            doc.body.includes(candidate.evidence),
          );
      const oldItems = db.query<LifeItem>(
        "SELECT * FROM life_items WHERE document_id=?",
        [id],
      );
      for (const old of oldItems.filter(
        (i) => !candidates.some((v) => v.key === i.source_key),
      )) {
        db.exec(
          "UPDATE life_items SET source_state='unavailable',reminder_generation=reminder_generation+1,updated_at=? WHERE id=?",
          [now, old.id],
        );
        db.exec("DELETE FROM scheduled_jobs WHERE id=?", [
          `life-item:${old.id}`,
        ]);
        cancelSourceNotifications(
          db,
          now,
          "life",
          old.id,
          "source_unavailable",
        );
        if (old.local_status === "needs_review")
          markItemMessages(db, now, c.member_id, old.id, "pending");
        else withdrawLifeMessages(db, now, old.id, c.member_id);
      }
      for (const candidate of candidates) {
        // Model output may only quote text actually present in the fetched source.
        if (!doc.body.includes(candidate.evidence)) continue;
        const old = oldItems.find((i) => i.source_key === candidate.key);
        // User-confirmed facts survive stale syncs; retain raw document evidence separately.
        if (old?.override_json)
          Object.assign(candidate, JSON.parse(old.override_json));
        const changed =
          !old ||
          old.due_at !== candidate.dueAt ||
          old.status !== candidate.status ||
          old.category !== candidate.category ||
          old.date_only !== Number(candidate.dateOnly);
        const itemId = old?.id ?? uuidv7(clock);
        db.exec(
          `INSERT INTO life_items(id,connection_id,document_id,member_id,source_key,title,category,due_at,date_only,evidence,status,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,category=excluded.category,due_at=excluded.due_at,date_only=excluded.date_only,evidence=excluded.evidence,status=excluded.status,revision=life_items.revision+?,updated_at=excluded.updated_at`,
          [
            itemId,
            c.id,
            id,
            c.member_id,
            candidate.key,
            candidate.title,
            candidate.category,
            candidate.dueAt,
            Number(candidate.dateOnly),
            candidate.evidence,
            candidate.status,
            now,
            now,
            Number(changed),
          ],
        );
        const same =
          !old &&
          db.queryOne<LifeItem>(
            "SELECT * FROM life_items WHERE member_id=? AND source_key=? AND due_at IS ? AND id!=? AND source_state='available' ORDER BY created_at LIMIT 1",
            [c.member_id, candidate.key, candidate.dueAt, itemId],
          );
        const subject = old?.subject_id ?? (same ? same.subject_id : itemId);
        const reason =
          old?.notified_revision != null && !old.local_status
            ? candidate.status === "cancelled"
              ? "cancelled"
              : old.due_at !== candidate.dueAt
                ? "rescheduled"
                : null
            : null;
        db.exec(
          "UPDATE life_items SET subject_id=?,source_state='available',previous_due_at=?,change_reason=? WHERE id=?",
          [
            subject,
            old?.due_at ?? null,
            changed ? reason : (old?.change_reason ?? null),
            itemId,
          ],
        );
        if (same && same.local_status)
          db.exec("UPDATE life_items SET local_status=? WHERE id=?", [
            same.local_status,
            itemId,
          ]);
        if (changed && old) {
          cancelSourceNotifications(db, now, "life", itemId, "facts_changed");
          const updated = db.queryOne<LifeItem>(
            "SELECT * FROM life_items WHERE id=?",
            [itemId],
          )!;
          const verified =
            old.local_status !== "needs_review" ||
            (old.review_source_version !== doc.version &&
              changed &&
              !old.override_json);
          if (verified) {
            if (old.local_status === "needs_review")
              db.exec(
                "UPDATE life_items SET local_status=NULL,review_source_version=NULL WHERE id=?",
                [itemId],
              );
            db.exec(
              "DELETE FROM notification_suppressions WHERE member_id=? AND source_kind='life' AND source_id=? AND reason='incorrect'",
              [c.member_id, itemId],
            );
            db.exec(
              "UPDATE life_items SET change_reason=NULL,notified_revision=CASE WHEN snooze_until IS NULL AND due_at-86400000<=? THEN revision ELSE NULL END WHERE id=?",
              [now, itemId],
            );
            for (const m of db.query<{ message_id: string }>(
              "SELECT DISTINCT message_id FROM notification_candidates WHERE member_id=? AND source_kind='life' AND source_id=? AND message_id IS NOT NULL",
              [c.member_id, itemId],
            ))
              corrections.set(
                m.message_id,
                !!corrections.get(m.message_id) ||
                  !old.local_status ||
                  old.local_status === "needs_review",
              );
          }
        }
        if (changed || old?.source_state !== "available")
          scheduleItem(
            db,
            clock,
            db.queryOne<LifeItem>("SELECT * FROM life_items WHERE id=?", [
              itemId,
            ])!,
          );
      }
    }
    for (const item of db.query<LifeItem>(
      "SELECT * FROM life_items WHERE member_id=? AND status='open' AND local_status IS NULL",
      [c.member_id],
    )) {
      if (hasDateConflict(db, item))
        withdrawLifeMessages(db, now, item.id, c.member_id);
    }
    db.exec(
      "UPDATE life_connections SET status='active',last_synced_at=?,last_error=NULL,updated_at=? WHERE id=?",
      [now, now, c.id],
    );
    for (const [message, notify] of corrections)
      completeMessageCorrection(
        db,
        clock,
        c.member_id,
        message,
        correctedLifeMessageText(db, message, c.member_id),
        "source",
        notify,
      );
    return true;
  });
}
export function actOnLifeItem(
  db: SqlDriver,
  clock: Clock,
  member: string,
  id: string,
  raw: unknown,
) {
  const action = lifeAction.parse(raw);
  return db.transaction(() => {
    assertViewer(db, { viewerMemberId: member, scope: "dm" });
    const item = db.queryOne<LifeItem>(
      "SELECT * FROM life_items WHERE id=? AND member_id=?",
      [id, member],
    );
    if (!item) throw new DomainError("forbidden");
    if (action.action === "acknowledge") {
      db.exec(
        "UPDATE life_items SET acknowledged_revision=revision,acknowledged_at=? WHERE member_id=? AND subject_id=?",
        [clock.now(), member, item.subject_id],
      );
      db.exec(
        "UPDATE notification_candidates SET mode='in_app',decision_reason='acknowledged' WHERE member_id=? AND status='published' AND source_kind='life' AND source_id IN (SELECT id FROM life_items WHERE member_id=? AND subject_id=?)",
        [member, member, item.subject_id],
      );
      db.exec(
        `UPDATE notification_deliveries SET read_at=? WHERE member_id=?
        AND EXISTS(SELECT 1 FROM notification_candidates c WHERE c.message_id=notification_deliveries.message_id AND c.member_id=? AND c.decision_reason='acknowledged')
        AND NOT EXISTS(SELECT 1 FROM notification_candidates c WHERE c.message_id=notification_deliveries.message_id AND c.member_id=? AND c.status='published' AND c.decision_reason!='acknowledged')`,
        [clock.now(), member, member, member],
      );
      for (const related of db.query<LifeItem>(
        "SELECT * FROM life_items WHERE member_id=? AND subject_id=? AND change_reason IS NOT NULL",
        [member, item.subject_id],
      )) {
        cancelSourceNotifications(
          db,
          clock.now(),
          "life",
          related.id,
          "acknowledged_change",
        );
        db.exec("DELETE FROM scheduled_jobs WHERE id=?", [
          "life-item:" + related.id,
        ]);
        db.exec(
          "UPDATE life_items SET change_reason=NULL,reminder_generation=reminder_generation+1 WHERE id=?",
          [related.id],
        );
        // Knowing a change does not cancel a separately requested future reminder.
        if (related.snooze_until && related.snooze_until > clock.now())
          scheduleItem(db, clock, {
            ...related,
            change_reason: null,
            reminder_generation: related.reminder_generation + 1,
            notified_revision: null,
          });
      }
      return { ok: true };
    }
    if (action.action === "snooze") {
      if (
        action.until <= clock.now() ||
        !item.due_at ||
        action.until >= item.due_at ||
        item.status !== "open" ||
        item.source_state !== "available" ||
        item.local_status ||
        hasDateConflict(db, item)
      )
        throw new DomainError("invalid");
      cancelSourceNotifications(db, clock.now(), "life", id, "snoozed");
      db.exec(
        "UPDATE life_items SET notified_revision=NULL,snooze_until=?,reminder_generation=reminder_generation+1 WHERE id=?",
        [action.until, id],
      );
      scheduleItem(
        db,
        clock,
        {
          ...item,
          notified_revision: null,
          snooze_until: action.until,
          reminder_generation: item.reminder_generation + 1,
        },
        action.until,
        true,
      );
    } else if (action.action === "use") {
      if (
        item.status !== "open" ||
        item.source_state !== "available" ||
        (item.local_status && item.local_status !== "needs_review") ||
        !item.due_at ||
        item.due_at <= clock.now()
      )
        throw new DomainError("invalid");
      for (const other of db.query<LifeItem>(
        "SELECT * FROM life_items WHERE member_id=? AND source_key=? AND id!=? AND status='open' AND local_status IS NULL",
        [member, item.source_key, id],
      )) {
        db.exec(
          "UPDATE life_items SET local_status='dismissed',updated_at=? WHERE id=?",
          [clock.now(), other.id],
        );
        db.exec("DELETE FROM scheduled_jobs WHERE id=?", [
          `life-item:${other.id}`,
        ]);
        cancelSourceNotifications(
          db,
          clock.now(),
          "life",
          other.id,
          "source_not_selected",
        );
        withdrawLifeMessages(db, clock.now(), other.id, member);
      }
      db.exec(
        "UPDATE life_items SET local_status=NULL,reminder_generation=reminder_generation+1 WHERE id=?",
        [id],
      );
      db.exec(
        "DELETE FROM notification_suppressions WHERE member_id=? AND source_kind='life' AND source_id=? AND reason='incorrect'",
        [member, id],
      );
      scheduleItem(db, clock, {
        ...item,
        local_status: null,
        reminder_generation: item.reminder_generation + 1,
      });
    } else {
      const local =
        action.action === "done"
          ? "done"
          : action.action === "incorrect"
            ? "needs_review"
            : "dismissed";
      for (const related of db.query<LifeItem>(
        "SELECT * FROM life_items WHERE member_id=? AND subject_id=?",
        [member, item.subject_id],
      )) {
        db.exec(
          "UPDATE life_items SET local_status=?,snooze_until=NULL,updated_at=? WHERE id=?",
          [local, clock.now(), related.id],
        );
        db.exec("DELETE FROM scheduled_jobs WHERE id=?", [
          `life-item:${related.id}`,
        ]);
        if (action.action === "incorrect") {
          db.exec(
            "UPDATE life_items SET review_source_version=(SELECT version FROM life_documents WHERE id=life_items.document_id) WHERE id=?",
            [related.id],
          );
          const messages = markItemMessages(
            db,
            clock.now(),
            member,
            related.id,
            "pending",
          );
          scheduleLifeSync(
            db,
            lifeConnection(db, member, related.connection_id),
            clock.now(),
          );
          for (const message of messages)
            db.exec(
              "INSERT OR REPLACE INTO scheduled_jobs VALUES(?,'message_review',?,?,'pending',?,?)",
              [
                "review:" + member + ":" + message,
                clock.now() + 1000,
                JSON.stringify({ member, message }),
                clock.now(),
                clock.now(),
              ],
            );
        } else withdrawLifeMessages(db, clock.now(), related.id, member, true);
        cancelSourceNotifications(db, clock.now(), "life", related.id, local);
      }
    }
    return { ok: true };
  });
}
export function setLifeCategories(
  db: SqlDriver,
  clock: Clock,
  member: string,
  id: string,
  categories: unknown,
) {
  return db.transaction(() => {
    const c = lifeConnection(db, member, id),
      scope = lifeScope.parse({ ...JSON.parse(c.scope_json), categories });
    db.exec(
      "UPDATE life_connections SET scope_json=?,updated_at=? WHERE id=?",
      [JSON.stringify(scope), clock.now(), id],
    );
    for (const i of db.query<LifeItem>(
      "SELECT * FROM life_items WHERE connection_id=?",
      [id],
    )) {
      if (
        !scope.categories.includes(
          i.category as (typeof scope.categories)[number],
        )
      ) {
        db.exec("DELETE FROM scheduled_jobs WHERE id=?", [`life-item:${i.id}`]);
        cancelSourceNotifications(
          db,
          clock.now(),
          "life",
          i.id,
          "category_disabled",
        );
      } else {
        db.exec(
          "UPDATE life_items SET reminder_generation=reminder_generation+1 WHERE id=?",
          [i.id],
        );
        scheduleItem(db, clock, {
          ...i,
          reminder_generation: i.reminder_generation + 1,
        });
      }
    }
    return { ok: true };
  });
}
function eligibleReminder(db: SqlDriver, clock: Clock, i: LifeItem) {
  if (
    i.local_status ||
    (i.status !== "open" && i.change_reason !== "cancelled") ||
    i.source_state !== "available" ||
    !i.due_at ||
    i.due_at <= clock.now() ||
    i.notified_revision === i.revision
  )
    return false;
  const scheduled = db.queryOne<{ run_at: number; payload_json: string }>(
    "SELECT run_at,payload_json FROM scheduled_jobs WHERE id=?",
    [`life-item:${i.id}`],
  );
  if (!scheduled || scheduled.run_at > clock.now()) return false;
  const plan = JSON.parse(scheduled.payload_json);
  const requested = !!plan.requested;
  const candidate =
    plan.candidateId &&
    db.queryOne<NotificationCandidate>(
      "SELECT * FROM notification_candidates WHERE id=? AND status='pending'",
      [plan.candidateId],
    );
  if (!candidate || candidate.source_version !== String(i.revision))
    return false;
  const duplicates = db.query<LifeItem>(
    "SELECT * FROM life_items WHERE member_id=? AND source_key=? AND id!=? AND status='open'",
    [i.member_id, i.source_key, i.id],
  );
  if (hasDateConflict(db, i)) return false;
  if (
    duplicates.some(
      (other) =>
        other.due_at === i.due_at &&
        (other.local_status === "done" ||
          other.notified_revision === other.revision),
    )
  )
    return false;
  const c = lifeConnection(db, i.member_id, i.connection_id),
    scope = lifeScope.parse(JSON.parse(c.scope_json));
  if (
    c.status !== "active" ||
    !c.last_synced_at ||
    clock.now() - c.last_synced_at > 3600000
  ) {
    scheduleItem(db, clock, i, clock.now() + 15 * 60000, requested);
    return false;
  }
  if (
    !scope.categories.includes(
      i.category as (typeof scope.categories)[number],
    ) ||
    (!requested && !settings(db, i.member_id)?.allow_proactive)
  )
    return false;
  if (
    blocked(
      i.title + i.evidence,
      effectiveBoundaries(
        db,
        { viewerMemberId: i.member_id, scope: "dm" },
        clock.now(),
      ),
    )
  )
    return false;
  return { requested, candidate: candidate as NotificationCandidate };
}
export function publishLifeReminder(
  db: SqlDriver,
  clock: Clock,
  id: string,
  revision: number,
) {
  return db.transaction(() => {
    const i = db.queryOne<LifeItem>("SELECT * FROM life_items WHERE id=?", [
      id,
    ]);
    if (!i || i.revision !== revision) return;
    const eligibility = eligibleReminder(db, clock, i);
    if (!eligibility) return;
    const at = eligibility.requested
      ? clock.now()
      : nextActiveWindow(db, i.member_id, clock.now());
    if (at > clock.now()) {
      scheduleItem(db, clock, i, at, eligibility.requested);
      return;
    }
    const dm = db.queryOne<{ id: string; owner_member_id: string }>(
      "SELECT id,owner_member_id FROM conversations WHERE kind='dm' AND owner_member_id=? AND status='active'",
      [i.member_id],
    );
    if (!dm) return;
    if (
      db.queryOne(
        "SELECT 1 FROM messages WHERE conversation_id=? AND status='streaming'",
        [dm.id],
      )
    ) {
      scheduleItem(db, clock, i, clock.now() + 60000, eligibility.requested);
      return;
    }
    // Coalesce due items; explicit snoozes keep their own requested trigger.
    const batch = [i];
    if (!eligibility.requested) {
      for (const other of db.query<LifeItem>(
        "SELECT i.* FROM life_items i JOIN scheduled_jobs j ON j.id='life-item:'||i.id WHERE i.member_id=? AND i.id!=? AND j.run_at<=? ORDER BY i.due_at,i.id",
        [i.member_id, i.id, clock.now()],
      )) {
        if (
          !batch.some(
            (v) =>
              v.source_key === other.source_key && v.due_at === other.due_at,
          ) &&
          eligibleReminder(db, clock, other)
        )
          batch.push(other);
      }
    }
    const parts = batch.map((item) => {
      const date = new Intl.DateTimeFormat("zh-CN", {
        timeZone: settings(db, item.member_id)?.tz ?? "Asia/Shanghai",
        month: "long",
        day: "numeric",
        ...(item.date_only
          ? {}
          : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
      }).format(item.due_at!);
      return {
        id: item.id,
        text:
          (item.details ? item.details + "；" : "") +
          (item.change_reason === "cancelled"
            ? `${item.title} — 来源明确已取消，原安排不再适用。`
            : `${item.title} — ${item.change_reason === "rescheduled" ? "时间已变更；新的时间" : item.date_only ? "日期" : "截止或发生时间"}：${date}。`),
      };
    });
    const message = insertMessage(
      db,
      clock,
      dm,
      null,
      reminderContent(parts),
      "done",
      null,
      null,
    );
    db.exec("UPDATE messages SET meta_json=? WHERE id=?", [
      JSON.stringify({ lifeItems: batch.map((v) => v.id), lifeParts: parts }),
      message.id,
    ]);
    for (const item of batch) {
      const entry = eligibleReminder(db, clock, item);
      if (entry)
        attachNotification(
          db,
          clock,
          entry.candidate,
          message.id,
          {
            kind: "proactive",
            preview: item.change_reason
              ? "你交给我的一件事有变化"
              : "有件你交给我的事，快到时间了",
          },
          batch.length > 1 ? "digest" : "notify",
        );
      db.exec(
        "UPDATE life_items SET notified_revision=?,snooze_until=NULL WHERE id=?",
        [item.revision, item.id],
      );
      db.exec("DELETE FROM scheduled_jobs WHERE id=?", [
        `life-item:${item.id}`,
      ]);
    }
    return {
      id: message.id,
      memberId: i.member_id,
      conversationId: dm.id,
      itemId: i.id,
      revision,
      requested: eligibility.requested,
    };
  });
}

export function lifeNotificationCurrent(
  db: SqlDriver,
  clock: Clock,
  messageId: string,
  member: string,
) {
  const message = db.queryOne<{ meta_json: string }>(
    "SELECT meta_json FROM messages WHERE id=? AND status='done'",
    [messageId],
  );
  if (!message || !settings(db, member)?.allow_proactive) return false;
  return (JSON.parse(message.meta_json).lifeItems ?? []).some((id: string) => {
    const item = db.queryOne<LifeItem>(
      "SELECT * FROM life_items WHERE id=? AND member_id=?",
      [id, member],
    );
    if (
      !item ||
      item.local_status ||
      (item.status !== "open" && item.change_reason !== "cancelled") ||
      item.source_state !== "available" ||
      !item.due_at ||
      item.due_at <= clock.now() ||
      hasDateConflict(db, item)
    )
      return false;
    const c = lifeConnection(db, member, item.connection_id);
    return (
      c.status === "active" &&
      !!c.last_synced_at &&
      clock.now() - c.last_synced_at <= 3600000 &&
      lifeScope
        .parse(JSON.parse(c.scope_json))
        .categories.includes(item.category as "course")
    );
  });
}

export function rescheduleLifeMember(
  db: SqlDriver,
  clock: Clock,
  member: string,
) {
  for (const i of db.query<LifeItem>(
    "SELECT * FROM life_items WHERE member_id=?",
    [member],
  )) {
    db.exec(
      "UPDATE life_items SET reminder_generation=reminder_generation+1 WHERE id=?",
      [i.id],
    );
    scheduleItem(db, clock, {
      ...i,
      reminder_generation: i.reminder_generation + 1,
    });
  }
}

export function lifeCandidateCurrent(
  db: SqlDriver,
  clock: Clock,
  c: NotificationCandidate,
) {
  const i = db.queryOne<LifeItem>(
    "SELECT * FROM life_items WHERE id=? AND member_id=?",
    [c.source_id, c.member_id],
  );
  if (
    !i ||
    String(i.revision) !== c.source_version ||
    i.local_status ||
    i.source_state !== "available" ||
    (i.snooze_until != null && i.snooze_until > clock.now())
  )
    return false;
  if (i.status !== "open" && c.reason !== "cancelled") return false;
  if (hasDateConflict(db, i)) return false;
  const connection = lifeConnection(db, i.member_id, i.connection_id);
  return (
    connection.status === "active" &&
    !!connection.last_synced_at &&
    clock.now() - connection.last_synced_at <= 3600000 &&
    lifeScope
      .parse(JSON.parse(connection.scope_json))
      .categories.includes(i.category as "course") &&
    !blocked(
      i.title + i.evidence,
      effectiveBoundaries(
        db,
        { scope: "dm", viewerMemberId: i.member_id },
        clock.now(),
      ),
    )
  );
}

// Existing deployments may already have life jobs without the candidate contract.
export function migrateLifeNotificationPlans(db: SqlDriver, clock: Clock) {
  db.transaction(() => {
    for (const job of db.query<{ payload_json: string; run_at: number }>(
      "SELECT payload_json,run_at FROM scheduled_jobs WHERE kind='life_reminder' AND status IN ('pending','dispatched') AND json_extract(payload_json,'$.candidateId') IS NULL",
    )) {
      const data = JSON.parse(job.payload_json);
      const item = db.queryOne<LifeItem>(
        "SELECT * FROM life_items WHERE id=?",
        [data.itemId],
      );
      if (item) scheduleItem(db, clock, item, job.run_at, !!data.requested);
    }
  });
}

export const lifeCorrection = z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    details: z.string().trim().min(1).max(1200).optional(),
    dueAt: z.number().int().positive().optional(),
    dateOnly: z.boolean().optional(),
  })
  .refine(
    (x) =>
      x.title !== undefined || x.dueAt !== undefined || x.details !== undefined,
    "请说明需要修改的事实",
  );
function correctedLifeText(db: SqlDriver, item: LifeItem) {
  const tz = settings(db, item.member_id)?.tz ?? "Asia/Shanghai";
  return (
    item.title +
    (item.details ? "，" + item.details : "") +
    (item.due_at
      ? "，时间为 " +
        (item.date_only
          ? new Date(item.due_at).toLocaleDateString("zh-CN", { timeZone: tz })
          : new Date(item.due_at).toLocaleString("zh-CN", { timeZone: tz }))
      : "") +
    (item.status === "cancelled" ? "，安排已取消" : "")
  );
}
export function correctLifeItem(
  db: SqlDriver,
  clock: Clock,
  member: string,
  id: string,
  raw: unknown,
) {
  const patch = lifeCorrection.parse(raw);
  return db.transaction(() => {
    assertViewer(db, { viewerMemberId: member, scope: "dm" });
    const item = db.queryOne<LifeItem>(
      "SELECT * FROM life_items WHERE id=? AND member_id=?",
      [id, member],
    );
    if (!item) throw new DomainError("forbidden");
    for (const related of db.query<LifeItem>(
      "SELECT * FROM life_items WHERE member_id=? AND subject_id=?",
      [member, item.subject_id],
    )) {
      cancelSourceNotifications(
        db,
        clock.now(),
        "life",
        related.id,
        "user_corrected",
      );
      db.exec("DELETE FROM scheduled_jobs WHERE id=?", [
        "life-item:" + related.id,
      ]);
      const override = {
        ...(related.override_json ? JSON.parse(related.override_json) : {}),
        ...patch,
      };
      const updated: LifeItem = {
        ...related,
        title: patch.title ?? related.title,
        details: patch.details ?? related.details,
        due_at: patch.dueAt ?? related.due_at,
        date_only:
          patch.dateOnly === undefined
            ? related.date_only
            : Number(patch.dateOnly),
        revision: related.revision + 1,
        reminder_generation: related.reminder_generation + 1,
        notified_revision: null,
        change_reason: null,
        snooze_until:
          related.snooze_until &&
          related.snooze_until > clock.now() &&
          related.snooze_until < (patch.dueAt ?? related.due_at ?? 0)
            ? related.snooze_until
            : null,
        local_status:
          related.local_status === "needs_review" ? null : related.local_status,
      };
      if (
        !updated.snooze_until &&
        updated.due_at &&
        updated.due_at - 86400000 <= clock.now()
      )
        updated.notified_revision = updated.revision;
      db.exec(
        `UPDATE life_items SET title=?,details=?,due_at=?,date_only=?,override_json=?,local_status=?,revision=?,reminder_generation=?,notified_revision=?,change_reason=NULL,snooze_until=?,review_source_version=NULL,updated_at=? WHERE id=?`,
        [
          updated.title,
          updated.details,
          updated.due_at,
          updated.date_only,
          JSON.stringify(override),
          updated.local_status,
          updated.revision,
          updated.reminder_generation,
          updated.notified_revision,
          updated.snooze_until,
          clock.now(),
          related.id,
        ],
      );
      db.exec(
        "DELETE FROM notification_suppressions WHERE member_id=? AND source_kind='life' AND source_id=? AND reason='incorrect'",
        [member, related.id],
      );
      scheduleItem(db, clock, updated);
      db.exec("INSERT INTO message_correction_audit VALUES(?,?,?,?,?,?,?,?)", [
        uuidv7(clock),
        member,
        null,
        related.id,
        JSON.stringify({
          title: related.title,
          dueAt: related.due_at,
          details: related.details,
        }),
        JSON.stringify(patch),
        "user",
        clock.now(),
      ]);
      for (const m of db.query<{ message_id: string }>(
        "SELECT DISTINCT message_id FROM notification_candidates WHERE member_id=? AND source_kind='life' AND source_id=? AND message_id IS NOT NULL",
        [member, related.id],
      ))
        completeMessageCorrection(
          db,
          clock,
          member,
          m.message_id,
          correctedLifeMessageText(db, m.message_id, member),
          "user",
        );
    }
    const next = db.queryOne<{ run_at: number }>(
      "SELECT run_at FROM scheduled_jobs WHERE id=? AND status='pending'",
      ["life-item:" + id],
    );
    return {
      ok: true,
      factsUpdated: true,
      oldRemindersCancelled: true,
      nextReminderAt: next?.run_at ?? null,
      notice: next
        ? "事实已修改，旧提醒已取消，后续提醒已重新安排。"
        : "事实已修改，旧提醒已取消；当前状态或时间不适合安排后续提醒。",
    };
  });
}

function correctedLifeMessageText(
  db: SqlDriver,
  message: string,
  member: string,
) {
  const items = db.query<LifeItem>(
    "SELECT DISTINCT i.* FROM life_items i JOIN notification_candidates c ON c.source_id=i.id AND c.source_kind='life' WHERE c.member_id=? AND c.message_id=? AND i.member_id=?",
    [member, message, member],
  );
  return items
    .map(
      (i) =>
        correctedLifeText(db, i) +
        (i.local_status === "needs_review" ? "（仍待核实）" : ""),
    )
    .join("；");
}
