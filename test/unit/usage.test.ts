import { describe, expect, it } from "vitest";
import { openDatabase } from "../../src/store/db";
import { getUsageStats, recordUsage } from "../../src/store/usage";

describe("usage", () => {
  it("records requests and aggregates recent failures", () => {
    const db = openDatabase(":memory:");
    recordUsage(db, {
      ts: "2026-01-01T00:00:00.000Z",
      provider: "mock",
      modelId: "one",
      status: 200,
      latencyMs: 10,
      tokensIn: 3,
      tokensOut: 4,
    });
    recordUsage(db, {
      ts: "2026-01-01T00:01:00.000Z",
      provider: "mock",
      modelId: "one",
      status: 500,
      latencyMs: 20,
    });

    expect(getUsageStats(db, 2, new Date("2026-01-01T00:02:00.000Z"))).toMatchObject({
      requests: 2,
      errors: 1,
      error_rate: 0.5,
      recent_errors: [{ provider: "mock", model_id: "one", status: 500 }],
    });
    db.close();
  });
});
