import { describe, expect, it } from "vitest";
import {
  getActiveCooldowns,
  isCoolingDown,
  parseRetryAfter,
  setCooldown,
} from "../../src/store/cooldowns";
import { openDatabase } from "../../src/store/db";

describe("cooldowns", () => {
  it("persists cooldowns and reports only active entries", () => {
    const db = openDatabase(":memory:");
    const now = new Date("2026-01-01T00:00:00.000Z");
    setCooldown(db, "mock", "one", 60, "rate_limit", now);
    setCooldown(db, "mock", "expired", -1, "old", now);

    expect(isCoolingDown(db, "mock", "one", now)).toBe(true);
    expect(isCoolingDown(db, "mock", "expired", now)).toBe(false);
    expect(getActiveCooldowns(db, now)).toEqual([
      {
        provider: "mock",
        model_id: "one",
        until_ts: "2026-01-01T00:01:00.000Z",
        reason: "rate_limit",
      },
    ]);
    db.close();
  });

  it("parses Retry-After seconds and HTTP dates", () => {
    expect(parseRetryAfter("12", new Date("2026-01-01T00:00:00.000Z"))).toBe(12);
    expect(
      parseRetryAfter("Thu, 01 Jan 2026 00:00:30 GMT", new Date("2026-01-01T00:00:00.000Z")),
    ).toBe(30);
    expect(parseRetryAfter("invalid", new Date("2026-01-01T00:00:00.000Z"))).toBeUndefined();
  });
});
