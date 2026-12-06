import type { SqlDriver } from "../storage/driver";
export function migrateLife(db: SqlDriver) {
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS life_connections(id TEXT PRIMARY KEY,member_id TEXT NOT NULL,provider TEXT NOT NULL,scope_json TEXT NOT NULL,status TEXT NOT NULL,credentials_json TEXT,generation INTEGER NOT NULL DEFAULT 1,last_synced_at INTEGER,last_error TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(member_id,provider))`,
    `CREATE TABLE IF NOT EXISTS life_documents(id TEXT PRIMARY KEY,connection_id TEXT NOT NULL,external_id TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,url TEXT NOT NULL,version TEXT NOT NULL,observed_at INTEGER NOT NULL,UNIQUE(connection_id,external_id))`,
    `CREATE TABLE IF NOT EXISTS life_items(id TEXT PRIMARY KEY,connection_id TEXT NOT NULL,document_id TEXT NOT NULL,member_id TEXT NOT NULL,source_key TEXT NOT NULL,title TEXT NOT NULL,category TEXT NOT NULL,due_at INTEGER,date_only INTEGER NOT NULL,evidence TEXT NOT NULL,status TEXT NOT NULL,local_status TEXT,revision INTEGER NOT NULL DEFAULT 1,notified_revision INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(document_id,source_key))`,
    `CREATE INDEX IF NOT EXISTS life_items_owner ON life_items(member_id,status,due_at)`,
    `CREATE TABLE IF NOT EXISTS life_oauth(state_hash TEXT PRIMARY KEY,connection_id TEXT NOT NULL,member_id TEXT NOT NULL,generation INTEGER NOT NULL,expires_at INTEGER NOT NULL,verifier TEXT NOT NULL)`,
  ])
    db.exec(sql);
  if (!db.query<{ name: string }>("PRAGMA table_info(life_documents)").some((c) => c.name === "extraction_version"))
    db.exec("ALTER TABLE life_documents ADD COLUMN extraction_version INTEGER NOT NULL DEFAULT 0");
  const fields: Record<string, string> = {
    override_json: "TEXT",
    details: "TEXT",
    review_source_version: "TEXT",
    source_state: "TEXT NOT NULL DEFAULT 'available'",
    subject_id: "TEXT",
    acknowledged_revision: "INTEGER",
    acknowledged_at: "INTEGER",
    snooze_until: "INTEGER",
    reminder_generation: "INTEGER NOT NULL DEFAULT 0",
    previous_due_at: "INTEGER",
    change_reason: "TEXT",
  };
  const present = new Set(
    db
      .query<{ name: string }>("PRAGMA table_info(life_items)")
      .map((x) => x.name),
  );
  for (const [name, type] of Object.entries(fields))
    if (!present.has(name))
      db.exec(`ALTER TABLE life_items ADD COLUMN ${name} ${type}`);
  db.exec("UPDATE life_items SET subject_id=id WHERE subject_id IS NULL");
  db.exec(
    "CREATE INDEX IF NOT EXISTS life_subject ON life_items(member_id,subject_id)",
  );
}
