import type { SqlDriver } from "../storage/driver";
import { appendEvent } from "../sync";
export function projectMessage<T extends { id: string }>(
  db: SqlDriver,
  member: string,
  row: T,
) {
  const feedback = db.queryOne<{
    review_state: string | null;
    corrected_content: string | null;
    hidden_at: number | null;
  }>(
    "SELECT review_state,corrected_content,hidden_at FROM message_feedback WHERE member_id=? AND message_id=?",
    [member, row.id],
  );
  const proactive = !!db.queryOne(
    "SELECT 1 FROM notification_candidates WHERE member_id=? AND message_id=?",
    [member, row.id],
  );
  const canStop = !!db.queryOne(
    "SELECT 1 FROM notification_candidates WHERE member_id=? AND message_id=? AND (source_kind IN ('life','workflow','question','ticket_status') OR (source_kind='correction' AND EXISTS(SELECT 1 FROM notification_candidates parent WHERE parent.message_id=notification_candidates.source_id AND parent.member_id=notification_candidates.member_id AND parent.source_kind IN ('life','workflow','question','ticket_status'))))",
    [member, row.id],
  );
  const original = db.queryOne<{ content: string }>(
    "SELECT old.content FROM messages m JOIN messages old ON old.id=m.reply_to_id AND old.conversation_id=m.conversation_id WHERE m.id=? AND EXISTS(SELECT 1 FROM notification_candidates c WHERE c.message_id=m.id AND c.member_id=? AND c.source_kind='correction')",
    [row.id, member],
  );
  return {
    ...row,
    proactive,
    correction_original: original?.content ?? null,
    can_reduce_frequency: !!db.queryOne(
      "SELECT 1 FROM notification_candidates WHERE member_id=? AND message_id=? AND category!='reminder'",
      [member, row.id],
    ),
    can_stop_reminding: canStop,
    review_state: feedback?.review_state ?? null,
    corrected_content: feedback?.corrected_content ?? null,
    hidden: feedback?.hidden_at != null,
  };
}
export function markMessage(
  db: SqlDriver,
  now: number,
  member: string,
  message: string,
  state: string,
  content: string | null = null,
) {
  db.exec(
    `INSERT INTO message_feedback(member_id,message_id,review_state,corrected_content,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(member_id,message_id) DO UPDATE SET review_state=excluded.review_state,corrected_content=excluded.corrected_content,updated_at=excluded.updated_at`,
    [member, message, state, content, now],
  );
  appendEvent(db, now, "message", message, member);
}
export function markItemMessages(
  db: SqlDriver,
  now: number,
  member: string,
  item: string,
  state: string,
  content: string | null = null,
) {
  const rows = db.query<{ message_id: string }>(
    "SELECT DISTINCT message_id FROM notification_candidates WHERE member_id=? AND source_kind='life' AND source_id=? AND message_id IS NOT NULL",
    [member, item],
  );
  for (const m of rows)
    markMessage(db, now, member, m.message_id, state, content);
  return rows.map((x) => x.message_id);
}
