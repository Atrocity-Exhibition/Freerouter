import type { DatabaseSync } from "node:sqlite";

export interface CooldownRow {
  provider: string;
  model_id: string;
  until_ts: string;
  reason: string;
}

export function setCooldown(
  db: DatabaseSync,
  provider: string,
  modelId: string,
  seconds: number,
  reason: string,
  now = new Date(),
): void {
  const until = new Date(now.getTime() + Math.max(0, seconds) * 1000).toISOString();
  db.prepare(
    `INSERT INTO cooldowns (provider, model_id, until_ts, reason)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(provider, model_id) DO UPDATE SET until_ts = excluded.until_ts, reason = excluded.reason`,
  ).run(provider, modelId, until, reason);
}

export function isCoolingDown(
  db: DatabaseSync,
  provider: string,
  modelId: string,
  now = new Date(),
): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS active FROM cooldowns WHERE provider = ? AND model_id = ? AND until_ts > ?",
    )
    .get(provider, modelId, now.toISOString()) as { active?: number } | undefined;
  return row?.active === 1;
}

export function getActiveCooldowns(db: DatabaseSync, now = new Date()): CooldownRow[] {
  return db
    .prepare(
      "SELECT provider, model_id, until_ts, reason FROM cooldowns WHERE until_ts > ? ORDER BY until_ts ASC",
    )
    .all(now.toISOString()) as unknown as CooldownRow[];
}

export function clearExpiredCooldowns(db: DatabaseSync, now = new Date()): void {
  db.prepare("DELETE FROM cooldowns WHERE until_ts <= ?").run(now.toISOString());
}

export function parseRetryAfter(value: string | null, now = new Date()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return undefined;
  return Math.max(0, (timestamp - now.getTime()) / 1000);
}
