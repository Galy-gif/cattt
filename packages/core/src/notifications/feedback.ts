import { z } from "zod";
import type { SqlDriver } from "../storage/driver";
import { type Clock, uuidv7 } from "../ids";
import { DomainError } from "../types";
import { conversation } from "../storage/conversations";
import {
  actOnLifeItem,
  scheduleLifeSync,
  lifeConnection,
  rescheduleLifeMember,
} from "../life/store";
import {
  cancelSourceNotifications,
  sourceTicket,
  preferenceCategory,
  type NotificationCandidate,
  offerNotification,
  attachNotification,
} from "./store";
import { markMessage } from "./message-state";
import { appendEvent } from "../sync";
import { insertMessage } from "../storage/messages";
export const messageFeedbackAction = z.enum([
  "incorrect",
  "stop",
  "less",
  "hide",
  "undo_hide",
]);
export function messageCandidates(
  db: SqlDriver,
  member: string,
  message: string,
) {
  const m = db.queryOne<{ conversation_id: string }>(
    "SELECT conversation_id FROM messages WHERE id=?",
    [message],
  );
  if (!m) throw new DomainError("forbidden");
  conversation(db, member, m.conversation_id);
  const rows = db.query<NotificationCandidate>(
    "SELECT * FROM notification_candidates WHERE member_id=? AND message_id=?",
    [member, message],
  );
  if (!rows.length) throw new DomainError("forbidden");
  const roots = rows.flatMap((c) =>
    c.source_kind === "correction"
      ? db.query<NotificationCandidate>(
          "SELECT * FROM notification_candidates WHERE member_id=? AND message_id=?",
          [member, c.source_id],
        )
      : [c],
  );
  return roots.length ? roots : rows;
}
export function feedbackMessage(
  db: SqlDriver,
  clock: Clock,
  member: string,
  message: string,
  raw: unknown,
) {
  const action = messageFeedbackAction.parse(raw);
  return db.transaction(() => {
    const candidates = messageCandidates(db, member, message),
      now = clock.now();
    if (
      action === "stop" &&
      !candidates.some((c) =>
        ["life", "workflow", "question", "ticket_status"].includes(
          c.source_kind,
        ),
      )
    )
      throw new DomainError("invalid");
    if (action === "less" && candidates.every((c) => c.category === "reminder"))
      throw new DomainError("invalid");
    if (action === "hide" || action === "undo_hide") {
      const previous = db.queryOne<{ hidden_at: number | null }>(
        "SELECT hidden_at FROM message_feedback WHERE member_id=? AND message_id=?",
        [member, message],
      );
      if (
        action === "undo_hide" &&
        (previous?.hidden_at == null || now - previous.hidden_at > 15000)
      )
        throw new DomainError("invalid");
      db.exec(
        `INSERT INTO message_feedback(member_id,message_id,hidden_at,updated_at) VALUES(?,?,?,?) ON CONFLICT(member_id,message_id) DO UPDATE SET hidden_at=excluded.hidden_at,updated_at=excluded.updated_at`,
        [member, message, action === "hide" ? now : null, now],
      );
      appendEvent(db, now, "message", message, member);
    } else if (action === "less") {
      for (const c of candidates) {
        if (c.category === "reminder") continue;
        db.exec(
          "INSERT OR REPLACE INTO notification_category_preferences VALUES(?,?,1)",
          [member, preferenceCategory(db, c)],
        );
      }
      if (candidates.some((c) => c.source_kind === "life"))
        rescheduleLifeMember(db, clock, member);
    } else {
      if (
        action === "incorrect" &&
        db.queryOne(
          "SELECT 1 FROM message_feedback WHERE member_id=? AND message_id=? AND review_state='pending'",
          [member, message],
        )
      )
        return { ok: true, notice: "已反馈，将核查这条信息。" };
      if (action === "incorrect")
        markMessage(db, now, member, message, "pending");
      for (const c of candidates) {
        if (
          action === "stop" &&
          !["life", "workflow", "question", "ticket_status"].includes(
            c.source_kind,
          )
        )
          continue;
        db.exec(
          "INSERT OR REPLACE INTO notification_suppressions VALUES(?,?,?,?)",
          [member, c.source_kind, c.source_id, action],
        );
        const ticket = sourceTicket(db, c.source_kind, c.source_id);
        if (ticket) {
          db.exec(
            "INSERT OR REPLACE INTO notification_suppressions VALUES(?,'ticket',?,?)",
            [member, ticket, action],
          );
          for (const linked of db.query<NotificationCandidate>(
            "SELECT * FROM notification_candidates WHERE member_id=?",
            [member],
          ))
            if (
              sourceTicket(db, linked.source_kind, linked.source_id) === ticket
            )
              cancelSourceNotifications(
                db,
                now,
                linked.source_kind,
                linked.source_id,
                action,
              );
        }
        if (c.source_kind === "life") {
          actOnLifeItem(db, clock, member, c.source_id, {
            action: action === "incorrect" ? "incorrect" : "dismiss",
          });
          if (action === "incorrect") {
            const item = db.queryOne<{ connection_id: string }>(
              "SELECT connection_id FROM life_items WHERE id=? AND member_id=?",
              [c.source_id, member],
            );
            if (item)
              scheduleLifeSync(
                db,
                lifeConnection(db, member, item.connection_id),
                now,
                now,
              );
          }
        }
        cancelSourceNotifications(db, now, c.source_kind, c.source_id, action);
        if (c.message_id)
          cancelSourceNotifications(
            db,
            now,
            "correction",
            c.message_id,
            action,
          );
      }
      if (action === "incorrect")
        db.exec(
          "INSERT OR REPLACE INTO scheduled_jobs VALUES(?,'message_review',? ,?,'pending',?,?)",
          [
            "review:" + member + ":" + message,
            now + 1000,
            JSON.stringify({ member, message }),
            now,
            now,
          ],
        );
    }
    return {
      ok: true,
      notice:
        action === "incorrect"
          ? "已反馈，将核查这条信息。"
          : action === "stop"
            ? "这件事不再主动提醒。"
            : action === "less"
              ? "这类主动消息会少一些。"
              : action === "hide"
                ? "已隐藏，仅对自己生效。"
                : "已恢复显示。",
    };
  });
}
export function completeMessageCorrection(
  db: SqlDriver,
  clock: Clock,
  member: string,
  message: string,
  content: string,
  origin: "user" | "source",
  notify = false,
) {
  const candidates = messageCandidates(db, member, message);
  const prior = db.queryOne<{
    review_state: string;
    corrected_content: string;
  }>(
    "SELECT review_state,corrected_content FROM message_feedback WHERE member_id=? AND message_id=?",
    [member, message],
  );
  if (
    prior?.review_state === "corrected" &&
    prior.corrected_content === content
  )
    return;
  cancelSourceNotifications(
    db,
    clock.now(),
    "correction",
    message,
    "superseded_correction",
  );
  const original = db.queryOne<{ content: string }>(
    "SELECT content FROM messages WHERE id=?",
    [message],
  )!;
  const unresolved = db.queryOne(
    "SELECT 1 FROM life_items i JOIN notification_candidates c ON c.source_kind='life' AND c.source_id=i.id WHERE c.member_id=? AND c.message_id=? AND i.local_status='needs_review'",
    [member, message],
  );
  markMessage(
    db,
    clock.now(),
    member,
    message,
    unresolved ? "pending" : "corrected",
    content,
  );
  for (const child of db.query<{ id: string }>(
    "SELECT m.id FROM messages m JOIN notification_candidates c ON c.message_id=m.id AND c.member_id=? AND c.source_kind='correction' WHERE m.reply_to_id=?",
    [member, message],
  ))
    markMessage(
      db,
      clock.now(),
      member,
      child.id,
      unresolved ? "pending" : "corrected",
      content,
    );
  db.exec("INSERT INTO message_correction_audit VALUES(?,?,?,?,?,?,?,?)", [
    uuidv7(clock),
    member,
    message,
    null,
    JSON.stringify(original),
    JSON.stringify({ content }),
    origin,
    clock.now(),
  ]);
  // A correction in the current conversation is acknowledged by the chat tool result, not pushed again.
  if (notify && origin === "source" && !unresolved) {
    const conv = db.queryOne<{ id: string; owner_member_id: string | null }>(
      "SELECT id,owner_member_id FROM conversations WHERE id=?",
      [candidates[0]!.conversation_id],
    )!;
    // Corrections sourced from personal data never leak into a shared space.
    if (conv.owner_member_id !== member) return;
    const m = insertMessage(
      db,
      clock,
      conv,
      null,
      "更正一下：" + content,
      "done",
      null,
      message,
    );
    const metadata = db.queryOne<{ meta_json: string }>(
      "SELECT meta_json FROM messages WHERE id=?",
      [message],
    );
    if (metadata)
      db.exec("UPDATE messages SET meta_json=? WHERE id=?", [
        JSON.stringify({
          ...JSON.parse(metadata.meta_json),
          correctionOf: message,
        }),
        m.id,
      ]);
    const c = offerNotification(db, clock, {
      key: "correction:" + message + ":" + m.id,
      member,
      conversation: conv.id,
      sourceKind: "correction",
      sourceId: message,
      version: m.id,
      category: "system",
      reason: "facts_corrected",
      notBefore: clock.now(),
      expiresAt: clock.now() + 86400000,
      requiresProactive: true,
    });
    if (c)
      attachNotification(db, clock, c, m.id, {
        kind: "system",
        preview: "之前的一条信息有更正",
      });
  }
}
