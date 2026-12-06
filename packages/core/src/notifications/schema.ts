import type { SqlDriver } from "../storage/driver";
export function migrateNotifications(db: SqlDriver) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS notification_preferences(member_id TEXT PRIMARY KEY,value_json TEXT NOT NULL)`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS message_feedback(member_id TEXT NOT NULL,message_id TEXT NOT NULL,review_state TEXT,corrected_content TEXT,hidden_at INTEGER,updated_at INTEGER NOT NULL,PRIMARY KEY(member_id,message_id))`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS notification_suppressions(member_id TEXT NOT NULL,source_kind TEXT NOT NULL,source_id TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(member_id,source_kind,source_id))`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS notification_category_preferences(member_id TEXT NOT NULL,category TEXT NOT NULL,reduced INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(member_id,category))`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS message_correction_audit(id TEXT PRIMARY KEY,member_id TEXT NOT NULL,message_id TEXT,item_id TEXT,before_json TEXT NOT NULL,after_json TEXT NOT NULL,origin TEXT NOT NULL,created_at INTEGER NOT NULL)`,
  );

  db.exec(`CREATE TABLE IF NOT EXISTS notification_candidates(
    id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, member_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL, source_kind TEXT NOT NULL, source_id TEXT NOT NULL,
    source_version TEXT NOT NULL, category TEXT NOT NULL, reason TEXT NOT NULL,
    payload_json TEXT NOT NULL, not_before INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    requires_proactive INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    mode TEXT NOT NULL DEFAULT 'wait', decision_reason TEXT, message_id TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  db.exec(
    `CREATE INDEX IF NOT EXISTS notifications_source ON notification_candidates(source_kind,source_id,status)`,
  );
  db.exec(`CREATE TABLE IF NOT EXISTS notification_deliveries(
    id TEXT PRIMARY KEY, member_id TEXT NOT NULL, message_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL, kind TEXT NOT NULL, preview TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, reserved_at INTEGER,
    accepted_at INTEGER, read_at INTEGER, last_error TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(member_id,message_id))`);
  db.exec(
    `CREATE TABLE IF NOT EXISTS notification_device_receipts(delivery_id TEXT NOT NULL,device_hash TEXT NOT NULL,accepted_at INTEGER NOT NULL,PRIMARY KEY(delivery_id,device_hash))`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS notifications_member_reserved ON notification_deliveries(member_id,reserved_at)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS notifications_delivery_due ON notification_deliveries(status,next_at)`,
  );
}
