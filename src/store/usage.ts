import type { DatabaseSync } from "node:sqlite";
import { BadArgumentsError } from "../util/errors";

export type UsageStatus = number | "aborted";
export type UsageGroupBy = "model" | "provider" | "day";

export interface UsageEntry {
  ts?: string;
  provider: string;
  modelId: string;
  requestedModel?: string;
  status: UsageStatus;
  latencyMs: number;
  ttfbMs?: number;
  tokensIn?: number;
  tokensOut?: number;
  estimated?: boolean;
  streamed?: boolean;
}

export interface UsageStats {
  requests: number;
  errors: number;
  aborted: number;
  error_rate: number;
  tokens_in: number;
  tokens_out: number;
  estimated: boolean;
  avg_latency_ms: number | null;
  recent_errors: Array<{ ts: string; provider: string; model_id: string; status: number }>;
}

export interface ModelUsageMetrics {
  requests: number;
  successes: number;
  errors: number;
  avgLatencyMs: number | null;
  lastSuccessTs: string | null;
}

export interface UsageAggregateRow {
  key: string;
  requests: number;
  errors: number;
  aborted: number;
  error_rate: number;
  tokens_in: number;
  tokens_out: number;
  estimated: boolean;
  avg_latency_ms: number | null;
  avg_ttfb_ms: number | null;
}

export interface UsageReport {
  by: UsageGroupBy;
  since: string;
  totals: Omit<UsageAggregateRow, "key">;
  rows: UsageAggregateRow[];
}

export function recordUsage(db: DatabaseSync, entry: UsageEntry): void {
  db.prepare(
    `INSERT INTO usage (
       ts, provider, model_id, requested_model, status, latency_ms, ttfb_ms,
       tokens_in, tokens_out, estimated, streamed
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.ts ?? new Date().toISOString(),
    entry.provider,
    entry.modelId,
    entry.requestedModel ?? null,
    entry.status,
    Math.max(0, Math.round(entry.latencyMs)),
    entry.ttfbMs === undefined ? null : Math.max(0, Math.round(entry.ttfbMs)),
    entry.tokensIn ?? null,
    entry.tokensOut ?? null,
    entry.estimated ? 1 : 0,
    entry.streamed ? 1 : 0,
  );
}

export function pruneUsage(db: DatabaseSync, retentionDays: number, now = new Date()): number {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const result = db.prepare("DELETE FROM usage WHERE ts < ?").run(cutoff);
  return Number(result.changes ?? 0);
}

export function getUsageStats(db: DatabaseSync, windowHours: number, now = new Date()): UsageStats {
  const since = new Date(now.getTime() - windowHours * 60 * 60 * 1000).toISOString();
  const aggregate = db
    .prepare(
      `SELECT COUNT(*) AS requests,
              SUM(CASE WHEN typeof(status) = 'integer' AND status >= 400 THEN 1 ELSE 0 END) AS errors,
              SUM(CASE WHEN status = 'aborted' THEN 1 ELSE 0 END) AS aborted,
              SUM(COALESCE(tokens_in, 0)) AS tokens_in,
              SUM(COALESCE(tokens_out, 0)) AS tokens_out,
              MAX(COALESCE(estimated, 0)) AS estimated,
              AVG(latency_ms) AS avg_latency_ms
       FROM usage WHERE ts >= ?`,
    )
    .get(since) as
    | {
        requests?: number;
        errors?: number;
        aborted?: number;
        tokens_in?: number;
        tokens_out?: number;
        estimated?: number;
        avg_latency_ms?: number | null;
      }
    | undefined;
  const requests = Number(aggregate?.requests ?? 0);
  const errors = Number(aggregate?.errors ?? 0);
  const aborted = Number(aggregate?.aborted ?? 0);
  const recentErrors = db
    .prepare(
      `SELECT ts, provider, model_id, status FROM usage
       WHERE ts >= ? AND typeof(status) = 'integer' AND status >= 400
       ORDER BY ts DESC LIMIT 5`,
    )
    .all(since) as unknown as UsageStats["recent_errors"];
  return {
    requests,
    errors,
    aborted,
    error_rate: requests === 0 ? 0 : errors / requests,
    tokens_in: Number(aggregate?.tokens_in ?? 0),
    tokens_out: Number(aggregate?.tokens_out ?? 0),
    estimated: Number(aggregate?.estimated ?? 0) > 0,
    avg_latency_ms:
      aggregate?.avg_latency_ms === null || aggregate?.avg_latency_ms === undefined
        ? null
        : Math.round(Number(aggregate.avg_latency_ms)),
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
              SUM(CASE WHEN status != 'aborted' THEN 1 ELSE 0 END) AS requests,
              SUM(CASE WHEN typeof(status) = 'integer' AND status < 400 THEN 1 ELSE 0 END) AS successes,
              SUM(CASE WHEN typeof(status) = 'integer' AND status >= 400 THEN 1 ELSE 0 END) AS errors,
              AVG(CASE WHEN typeof(status) = 'integer' AND status < 400 THEN latency_ms ELSE NULL END) AS success_latency_ms,
              AVG(CASE WHEN status != 'aborted' THEN latency_ms ELSE NULL END) AS all_latency_ms,
              MAX(CASE WHEN typeof(status) = 'integer' AND status < 400 THEN ts ELSE NULL END) AS last_success_ts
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

const UNIT_MS: Record<string, number> = {
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};

export function parseSinceDuration(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "all") {
    return null;
  }
  const match = /^([0-9]+(?:\.[0-9]+)?)([mhdw])$/.exec(trimmed);
  if (!match) {
    throw new BadArgumentsError(
      `Invalid --since duration "${raw}". Use e.g. 30m, 24h, 7d, 2w, or all.`,
    );
  }
  const amount = Number(match[1]);
  const unit = match[2];
  const multiplier = unit ? UNIT_MS[unit] : undefined;
  if (!Number.isFinite(amount) || amount <= 0 || multiplier === undefined) {
    throw new BadArgumentsError(
      `Invalid --since duration "${raw}". Use e.g. 30m, 24h, 7d, 2w, or all.`,
    );
  }
  return Math.round(amount * multiplier);
}

export function getUsageReport(
  db: DatabaseSync,
  options: {
    sinceMs?: number | null;
    sinceLabel?: string;
    by: UsageGroupBy;
    now?: Date;
  },
): UsageReport {
  const now = options.now ?? new Date();
  const sinceIso =
    options.sinceMs === null || options.sinceMs === undefined
      ? null
      : new Date(now.getTime() - options.sinceMs).toISOString();

  const groupExpr =
    options.by === "model"
      ? "provider || '/' || model_id"
      : options.by === "provider"
        ? "provider"
        : "substr(ts, 1, 10)";
  const orderExpr =
    options.by === "day" ? "group_key DESC" : "requests DESC, tokens_out DESC, group_key ASC";
  const whereClause = sinceIso === null ? "" : "WHERE ts >= ?";
  const params = sinceIso === null ? [] : [sinceIso];

  const rowsRaw = db
    .prepare(
      `SELECT ${groupExpr} AS group_key,
              COUNT(*) AS requests,
              SUM(CASE WHEN typeof(status) = 'integer' AND status >= 400 THEN 1 ELSE 0 END) AS errors,
              SUM(CASE WHEN status = 'aborted' THEN 1 ELSE 0 END) AS aborted,
              SUM(COALESCE(tokens_in, 0)) AS tokens_in,
              SUM(COALESCE(tokens_out, 0)) AS tokens_out,
              MAX(COALESCE(estimated, 0)) AS estimated,
              AVG(latency_ms) AS avg_latency_ms,
              AVG(ttfb_ms) AS avg_ttfb_ms
       FROM usage
       ${whereClause}
       GROUP BY group_key
       ORDER BY ${orderExpr}`,
    )
    .all(...params) as Array<{
    group_key: string;
    requests: number;
    errors: number;
    aborted: number;
    tokens_in: number;
    tokens_out: number;
    estimated: number;
    avg_latency_ms: number | null;
    avg_ttfb_ms: number | null;
  }>;

  const totalRaw = db
    .prepare(
      `SELECT COUNT(*) AS requests,
              SUM(CASE WHEN typeof(status) = 'integer' AND status >= 400 THEN 1 ELSE 0 END) AS errors,
              SUM(CASE WHEN status = 'aborted' THEN 1 ELSE 0 END) AS aborted,
              SUM(COALESCE(tokens_in, 0)) AS tokens_in,
              SUM(COALESCE(tokens_out, 0)) AS tokens_out,
              MAX(COALESCE(estimated, 0)) AS estimated,
              AVG(latency_ms) AS avg_latency_ms,
              AVG(ttfb_ms) AS avg_ttfb_ms
       FROM usage
       ${whereClause}`,
    )
    .get(...params) as
    | {
        requests?: number;
        errors?: number;
        aborted?: number;
        tokens_in?: number;
        tokens_out?: number;
        estimated?: number;
        avg_latency_ms?: number | null;
        avg_ttfb_ms?: number | null;
      }
    | undefined;

  const mapRow = (row: {
    requests?: number;
    errors?: number;
    aborted?: number;
    tokens_in?: number;
    tokens_out?: number;
    estimated?: number;
    avg_latency_ms?: number | null;
    avg_ttfb_ms?: number | null;
  }): Omit<UsageAggregateRow, "key"> => {
    const requests = Number(row.requests ?? 0);
    const errors = Number(row.errors ?? 0);
    return {
      requests,
      errors,
      aborted: Number(row.aborted ?? 0),
      error_rate: requests === 0 ? 0 : errors / requests,
      tokens_in: Number(row.tokens_in ?? 0),
      tokens_out: Number(row.tokens_out ?? 0),
      estimated: Number(row.estimated ?? 0) > 0,
      avg_latency_ms:
        row.avg_latency_ms === null || row.avg_latency_ms === undefined
          ? null
          : Math.round(Number(row.avg_latency_ms)),
      avg_ttfb_ms:
        row.avg_ttfb_ms === null || row.avg_ttfb_ms === undefined
          ? null
          : Math.round(Number(row.avg_ttfb_ms)),
    };
  };

  return {
    by: options.by,
    since: options.sinceLabel ?? (sinceIso === null ? "all" : "custom"),
    totals: mapRow(totalRaw ?? {}),
    rows: rowsRaw.map((row) => ({
      key: row.group_key,
      ...mapRow(row),
    })),
  };
}
