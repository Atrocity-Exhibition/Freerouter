import type { DatabaseSync } from "node:sqlite";

export interface UsageEntry {
  ts?: string;
  provider: string;
  modelId: string;
  status: number;
  latencyMs: number;
  tokensIn?: number;
  tokensOut?: number;
}

export interface UsageStats {
  requests: number;
  errors: number;
  error_rate: number;
  recent_errors: Array<{ ts: string; provider: string; model_id: string; status: number }>;
}

export interface ModelUsageMetrics {
  requests: number;
  successes: number;
  errors: number;
  avgLatencyMs: number | null;
  lastSuccessTs: string | null;
}

export function recordUsage(db: DatabaseSync, entry: UsageEntry): void {
  db.prepare(
    `INSERT INTO usage (ts, provider, model_id, status, latency_ms, tokens_in, tokens_out)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.ts ?? new Date().toISOString(),
    entry.provider,
    entry.modelId,
    entry.status,
    entry.latencyMs,
    entry.tokensIn ?? null,
    entry.tokensOut ?? null,
  );
}

export function getUsageStats(db: DatabaseSync, windowHours: number, now = new Date()): UsageStats {
  const since = new Date(now.getTime() - windowHours * 60 * 60 * 1000).toISOString();
  const aggregate = db
    .prepare(
      `SELECT COUNT(*) AS requests,
              SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors
       FROM usage WHERE ts >= ?`,
    )
    .get(since) as { requests?: number; errors?: number } | undefined;
  const requests = Number(aggregate?.requests ?? 0);
  const errors = Number(aggregate?.errors ?? 0);
  const recentErrors = db
    .prepare(
      `SELECT ts, provider, model_id, status FROM usage
       WHERE ts >= ? AND status >= 400 ORDER BY ts DESC LIMIT 5`,
    )
    .all(since) as unknown as UsageStats["recent_errors"];
  return {
    requests,
    errors,
    error_rate: requests === 0 ? 0 : errors / requests,
    recent_errors: recentErrors,
  };
}

export function getModelUsageMetrics(
  db: DatabaseSync,
  windowHours = 24,
  now = new Date(),
): Map<string, ModelUsageMetrics> {
  const since = new Date(now.getTime() - windowHours * 60 * 60 * 1000).toISOString();
  const rows = db
    .prepare(
      `SELECT provider,
              model_id,
              COUNT(*) AS requests,
              SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END) AS successes,
              SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors,
              AVG(CASE WHEN status < 400 THEN latency_ms ELSE NULL END) AS success_latency_ms,
              AVG(latency_ms) AS all_latency_ms,
              MAX(CASE WHEN status < 400 THEN ts ELSE NULL END) AS last_success_ts
       FROM usage
       WHERE ts >= ?
       GROUP BY provider, model_id`,
    )
    .all(since) as Array<{
    provider: string;
    model_id: string;
    requests: number;
    successes: number;
    errors: number;
    success_latency_ms: number | null;
    all_latency_ms: number | null;
    last_success_ts: string | null;
  }>;

  const map = new Map<string, ModelUsageMetrics>();
  for (const row of rows) {
    const avgLatency = row.success_latency_ms ?? row.all_latency_ms;
    map.set(`${row.provider}/${row.model_id}`, {
      requests: Number(row.requests ?? 0),
      successes: Number(row.successes ?? 0),
      errors: Number(row.errors ?? 0),
      avgLatencyMs: avgLatency === null ? null : Number(avgLatency),
      lastSuccessTs: row.last_success_ts ?? null,
    });
  }
  return map;
}
