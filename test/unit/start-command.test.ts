import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  startSyncLoop,
  syncIntervalMs,
  syncProvidersForStartup,
} from "../../src/cli/commands/start";
import type { Provider } from "../../src/registry/schema";
import { openDatabase } from "../../src/store/db";
import { listModels } from "../../src/store/models";

let db: DatabaseSync;

beforeEach(() => {
  db = openDatabase(":memory:");
});

afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function provider(overrides: Partial<Provider> & Pick<Provider, "id">): Provider {
  return {
    name: overrides.id,
    base_url: "https://example.test/v1",
    api_style: "openai",
    auth: { type: "bearer" },
    models_endpoint: "/models",
    free_rule: { type: "suffix", value: ":free" },
    ...overrides,
  };
}

describe("syncProvidersForStartup", () => {
  it("skips key-required providers without a key and syncs the rest", async () => {
    const fetchCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchCalls.push(String(url));
        return new Response(JSON.stringify({ data: [{ id: "model-a:free" }, { id: "paid" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const log: string[] = [];
    const warn: string[] = [];
    await syncProvidersForStartup(
      db,
      [
        provider({ id: "needs-key", key_env: "MISSING_KEY" }),
        provider({ id: "has-key", key_env: "HAS_KEY" }),
        provider({ id: "keyless" }),
      ],
      new Map([["has-key", "secret"]]),
      { log: (message) => log.push(message), warn: (message) => warn.push(message) },
    );

    expect(log).toContain("needs-key: skipped (no key)");
    expect(fetchCalls).toHaveLength(2);
    expect(listModels(db, { provider: "has-key" }).map((row) => row.model_id)).toEqual([
      "model-a:free",
    ]);
    expect(listModels(db, { provider: "keyless" }).map((row) => row.model_id)).toEqual([
      "model-a:free",
    ]);
    expect(warn).toEqual([]);
  });
});

describe("sync loop", () => {
  it("converts hours to milliseconds", () => {
    expect(syncIntervalMs(6)).toBe(6 * 60 * 60 * 1000);
    expect(syncIntervalMs(0.0000001)).toBe(1);
  });

  it("runs the callback on each interval and stops when cleared", async () => {
    vi.useFakeTimers();
    const sync = vi.fn(async () => {});
    const timer = startSyncLoop(1, sync);

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(sync).toHaveBeenCalledTimes(1);

    clearInterval(timer);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(sync).toHaveBeenCalledTimes(1);
  });
});
