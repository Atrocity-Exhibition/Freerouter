import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../../src/store/db";
import { migrate } from "../../src/store/migrations";
import {
  getModelUsageMetrics,
  getUsageReport,
  getUsageStats,
  parseSinceDuration,
  pruneUsage,
  recordUsage,
} from "../../src/store/usage";

const require = createRequire(import.meta.url);
const { DatabaseSync: SqliteDatabase } = require("node:sqlite") as typeof import("node:sqlite");

describe("usage", () => {
  it("records requests and aggregates recent failures while excluding client aborts from error rate", () => {
    const db = openDatabase(":memory:");
    recordUsage(db, {
      ts: "2026-01-01T00:00:00.000Z",
      provider: "mock",
      modelId: "one",
      requestedModel: "free/auto",
      status: 200,
      latencyMs: 100,
      ttfbMs: 30,
      tokensIn: 30,
      tokensOut: 40,
      estimated: false,
      streamed: true,
    });
    recordUsage(db, {
      ts: "2026-01-01T00:00:30.000Z",
      provider: "mock",
      modelId: "one",
      requestedModel: "free/auto",
      status: "aborted",
      latencyMs: 50,
      ttfbMs: 25,
      tokensIn: 30,
      tokensOut: 12,
      estimated: true,
      streamed: true,
    });
    recordUsage(db, {
      ts: "2026-01-01T00:01:00.000Z",
      provider: "mock",
      modelId: "one",
      status: 500,
      latencyMs: 20,
    });

    const stats = getUsageStats(db, 2, new Date("2026-01-01T00:02:00.000Z"));
    expect(stats).toMatchObject({
      requests: 3,
      errors: 1,
      aborted: 1,
      error_rate: 1 / 3,
      tokens_in: 60,
      tokens_out: 52,
      estimated: true,
      recent_errors: [{ provider: "mock", model_id: "one", status: 500 }],
    });

    const metrics = getModelUsageMetrics(db, 2, new Date("2026-01-01T00:02:00.000Z"));
    expect(metrics.get("mock/one")).toMatchObject({
      requests: 2,
      successes: 1,
      errors: 1,
    });
    db.close();
  });

  it("migrates v1 usage tables to v2 preserving existing rows", () => {
    const db: DatabaseSync = new SqliteDatabase(":memory:");
    db.exec(`
      CREATE TABLE models (
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        context_length INTEGER,
        supports_tools INTEGER,
        synced_at TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (provider, model_id)
      );
      CREATE TABLE cooldowns (
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        until_ts TEXT NOT NULL,
        reason TEXT NOT NULL,
        PRIMARY KEY (provider, model_id)
      );
      CREATE TABLE usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        status INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        tokens_in INTEGER,
        tokens_out INTEGER
      );
      INSERT INTO usage (ts, provider, model_id, status, latency_ms, tokens_in, tokens_out)
      VALUES ('2026-01-01T00:00:00.000Z', 'groq', 'llama:free', 200, 120, 10, 20);
      PRAGMA user_version = 1;
    `);

    migrate(db);

    const columns = (db.prepare("PRAGMA table_info(usage)").all() as Array<{ name: string }>).map(
      (col) => col.name,
    );
    expect(columns).toEqual(
      expect.arrayContaining(["requested_model", "ttfb_ms", "estimated", "streamed"]),
    );

    const row = db.prepare("SELECT * FROM usage").get() as Record<string, unknown>;
    expect(row).toMatchObject({
      provider: "groq",
      model_id: "llama:free",
      tokens_in: 10,
      tokens_out: 20,
      estimated: 0,
      streamed: 0,
    });
    db.close();
  });

  it("prunes rows older than usage_retention_days", () => {
    const db = openDatabase(":memory:");
    recordUsage(db, {
      ts: "2026-01-01T00:00:00.000Z",
      provider: "groq",
      modelId: "old:free",
      status: 200,
      latencyMs: 50,
    });
    recordUsage(db, {
      ts: "2026-04-05T00:00:00.000Z",
      provider: "groq",
      modelId: "fresh:free",
      status: 200,
      latencyMs: 50,
    });

    const removed = pruneUsage(db, 90, new Date("2026-04-10T00:00:00.000Z"));
    expect(removed).toBe(1);
    const remaining = db.prepare("SELECT model_id FROM usage").all() as Array<{ model_id: string }>;
    expect(remaining.map((r) => r.model_id)).toEqual(["fresh:free"]);
    db.close();
  });

  it("parses since durations and aggregates reports by model, provider, and day", () => {
    expect(parseSinceDuration("7d")).toBe(7 * 24 * 60 * 60 * 1000);
    expect(parseSinceDuration("24h")).toBe(24 * 60 * 60 * 1000);
    expect(parseSinceDuration("30m")).toBe(30 * 60 * 1000);
    expect(parseSinceDuration("all")).toBeNull();
    expect(() => parseSinceDuration("0d")).toThrow();
    expect(() => parseSinceDuration("bogus")).toThrow();

    const db = openDatabase(":memory:");
    const now = new Date("2026-01-10T12:00:00.000Z");
    recordUsage(db, {
      ts: "2026-01-01T10:00:00.000Z", // outside 7d
      provider: "groq",
      modelId: "old:free",
      status: 200,
      latencyMs: 50,
      tokensIn: 999,
      tokensOut: 999,
    });
    recordUsage(db, {
      ts: "2026-01-09T10:00:00.000Z",
      provider: "groq",
      modelId: "llama:free",
      status: 200,
      latencyMs: 100,
      ttfbMs: 40,
      tokensIn: 100,
      tokensOut: 50,
      estimated: false,
      streamed: false,
    });
    recordUsage(db, {
      ts: "2026-01-10T10:00:00.000Z",
      provider: "openrouter",
      modelId: "qwen:free",
      requestedModel: "free/auto",
      status: 200,
      latencyMs: 200,
      ttfbMs: 80,
      tokensIn: 40,
      tokensOut: 20,
      estimated: true,
      streamed: true,
    });
    recordUsage(db, {
      ts: "2026-01-10T11:00:00.000Z",
      provider: "openrouter",
      modelId: "qwen:free",
      requestedModel: "free/auto",
      status: 502,
      latencyMs: 300,
    });

    const byModel = getUsageReport(db, {
      sinceMs: parseSinceDuration("7d"),
      by: "model",
      now,
    });
    expect(byModel.totals).toMatchObject({
      requests: 3,
      errors: 1,
      aborted: 0,
      tokens_in: 140,
      tokens_out: 70,
      estimated: true,
      avg_latency_ms: 200,
    });
    expect(byModel.rows).toEqual([
      expect.objectContaining({
        key: "openrouter/qwen:free",
        requests: 2,
        errors: 1,
        tokens_in: 40,
        tokens_out: 20,
        estimated: true,
        avg_latency_ms: 250,
      }),
      expect.objectContaining({
        key: "groq/llama:free",
        requests: 1,
        errors: 0,
        tokens_in: 100,
        tokens_out: 50,
        estimated: false,
        avg_latency_ms: 100,
      }),
    ]);

    const byProvider = getUsageReport(db, {
      sinceMs: parseSinceDuration("7d"),
      by: "provider",
      now,
    });
    expect(byProvider.rows.map((r) => r.key)).toEqual(["openrouter", "groq"]);

    const byDay = getUsageReport(db, {
      sinceMs: parseSinceDuration("7d"),
      by: "day",
      now,
    });
    expect(byDay.rows.map((r) => r.key)).toEqual(["2026-01-10", "2026-01-09"]);
    db.close();
  });
});
