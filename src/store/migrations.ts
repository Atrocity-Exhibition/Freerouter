import type { DatabaseSync } from "node:sqlite";

const MIGRATIONS: string[] = [
  `
    CREATE TABLE IF NOT EXISTS models (
      provider TEXT NOT NULL,
      model_id TEXT NOT NULL,
      context_length INTEGER,
      supports_tools INTEGER,
      synced_at TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (provider, model_id)
    );

    CREATE TABLE IF NOT EXISTS cooldowns (
      provider TEXT NOT NULL,
      model_id TEXT NOT NULL,
      until_ts TEXT NOT NULL,
      reason TEXT NOT NULL,
      PRIMARY KEY (provider, model_id)
    );

    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      provider TEXT NOT NULL,
      model_id TEXT NOT NULL,
      status INTEGER NOT NULL,
      latency_ms INTEGER NOT NULL,
      tokens_in INTEGER,
      tokens_out INTEGER
    );
  `,
  `
    ALTER TABLE usage ADD COLUMN requested_model TEXT;
    ALTER TABLE usage ADD COLUMN ttfb_ms INTEGER;
    ALTER TABLE usage ADD COLUMN estimated INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE usage ADD COLUMN streamed INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage(ts);
  `,
];

export function migrate(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const current = row?.user_version ?? 0;

  for (let index = current; index < MIGRATIONS.length; index += 1) {
    const migration = MIGRATIONS[index];
    if (!migration) {
      continue;
    }
    db.exec("BEGIN");
    try {
      db.exec(migration);
      db.exec(`PRAGMA user_version = ${index + 1}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
