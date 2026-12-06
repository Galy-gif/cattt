import type { SqlDriver } from "../storage/driver";
import type { Clock } from "../ids";
import {
  deliveryCandidates,
  sourceSuppressed,
  type NotificationCandidate,
  type NotificationDelivery,
} from "../notifications/store";
import { lifeCandidateCurrent } from "../life/store";
import { speakCandidateCurrent } from "./triage";
import {
  workflowCandidateCurrent,
  questionCandidateCurrent,
} from "./publication";
import { blocked, effectiveBoundaries } from "../memory/recall";
import { settings } from "./attention";
export function notificationCurrent(
  db: SqlDriver,
  clock: Clock,
  c: NotificationCandidate,
) {
  if (
    !db.queryOne(
      `SELECT 1 FROM conversations v JOIN members m ON m.id=? AND m.left_at IS NULL
    WHERE v.id=? AND v.status='active' AND (v.kind='group' OR v.owner_member_id=m.id)`,
      [c.member_id, c.conversation_id],
    )
  )
    return false;
  if (
    c.decision_reason === "acknowledged" ||
    c.expires_at <= clock.now() ||
    (c.requires_proactive && !settings(db, c.member_id)?.allow_proactive)
  )
    return false;
  if (sourceSuppressed(db, c.member_id, c.source_kind, c.source_id))
    return false;
  if (c.source_kind === "correction")
    return !!db.queryOne(
      "SELECT 1 FROM message_feedback WHERE member_id=? AND message_id=? AND review_state='corrected'",
      [c.member_id, c.source_id],
    );
  if (c.message_id) {
    const msg = db.queryOne<{ content: string }>(
      "SELECT content FROM messages WHERE id=? AND status='done'",
      [c.message_id],
    );
    const diary = db.queryOne("SELECT 1 FROM cat_diaries WHERE id=?", [
      c.message_id,
    ]);
    if (!msg && !diary) return false;
    if (
      msg &&
      blocked(
        msg.content,
        effectiveBoundaries(
          db,
          { scope: "dm", viewerMemberId: c.member_id },
          clock.now(),
        ),
      )
    )
      return false;
  }
  if (c.source_kind === "life") return lifeCandidateCurrent(db, clock, c);
  if (c.source_kind === "speak") return speakCandidateCurrent(db, clock, c);
  if (c.source_kind === "question")
    return questionCandidateCurrent(db, clock, c);
  if (c.source_kind === "workflow")
    return workflowCandidateCurrent(db, clock, c);
  if (c.source_kind === "ticket_status") {
    const state = db.queryOne<{ status: string }>(
      "SELECT status FROM tickets WHERE id=? AND creator_member_id=?",
      [c.source_id, c.member_id],
    );
    return !!state && state.status === c.source_version;
  }
  return false;
}
export function notificationDeliveryCurrent(
  db: SqlDriver,
  clock: Clock,
  d: NotificationDelivery,
) {
  const current = db.queryOne<{
    status: string;
    read_at: number | null;
    attempts: number;
  }>("SELECT status,read_at,attempts FROM notification_deliveries WHERE id=?", [
    d.id,
  ]);
  if (
    current?.status !== "sending" ||
    current.read_at != null ||
    current.attempts !== d.attempts
  )
    return false;
  return deliveryCandidates(db, d).some((c) =>
    notificationCurrent(db, clock, c),
  );
}
