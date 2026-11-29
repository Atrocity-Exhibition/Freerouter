import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDefaultConfig, ROUTING_STRATEGIES } from "../../src/config/schema";
import type { ResolvedModel } from "../../src/gateway/resolve";
import type { Provider } from "../../src/registry/schema";
import {
  listRoutingStrategies,
  orderCandidates,
  routeStrategyFor,
  StrategyRuntimeState,
} from "../../src/router/strategy";
import { openDatabase } from "../../src/store/db";
import { upsertModels } from "../../src/store/models";
import { recordUsage } from "../../src/store/usage";

let db: DatabaseSync;

const providerA: Provider = {
  id: "alpha",
  name: "Alpha",
  base_url: "https://alpha.example.com/v1",
  api_style: "openai",
  auth: { type: "bearer" },
  models_endpoint: "/models",
  free_rule: { type: "suffix", value: ":free" },
  key_env: "ALPHA_KEY",
};

const providerB: Provider = {
  id: "beta",
  name: "Beta",
  base_url: "https://beta.example.com/v1",
  api_style: "openai",
  auth: { type: "bearer" },
  models_endpoint: "/models",
  free_rule: { type: "suffix", value: ":free" },
  key_env: "BETA_KEY",
};

function makeCandidate(
  provider: Provider,
  modelId: string,
  contextLength: number | null,
  supportsTools = true,
): ResolvedModel {
  return {
    requested: `${provider.id}/${modelId}`,
    canonical: `${provider.id}/${modelId}`,
    provider,
    model: {
      provider: provider.id,
      model_id: modelId,
      context_length: contextLength,
      supports_tools: supportsTools ? 1 : 0,
      synced_at: "2026-11-29T00:00:00.000Z",
    },
  };
}

const candidates = [
  makeCandidate(providerA, "small:free", 8_192),
  makeCandidate(providerB, "medium:free", 32_768),
  makeCandidate(providerA, "large:free", 131_072),
];

beforeEach(() => {
  db = openDatabase(":memory:");
  upsertModels(
    db,
    "alpha",
    [
      { id: "small:free", contextLength: 8_192, supportsTools: true },
      { id: "large:free", contextLength: 131_072, supportsTools: true },
    ],
    "2026-11-29T00:00:00.000Z",
  );
  upsertModels(
    db,
    "beta",
    [{ id: "medium:free", contextLength: 32_768, supportsTools: true }],
    "2026-11-29T00:00:00.000Z",
  );
});

afterEach(() => {
  db.close();
});

function mustAt<T>(items: T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`Missing test candidate at index ${index}`);
  }
  return item;
}

describe("routing strategies", () => {
  it("lists metadata for every supported strategy", () => {
    const listed = listRoutingStrategies();
    expect(listed.map((item) => item.id)).toEqual([...ROUTING_STRATEGIES]);
    expect(listed.every((item) => item.description.length > 0)).toBe(true);
  });

  it("looks up per-route strategies from config with priority as fallback", () => {
    const config = {
      ...createDefaultConfig(),
      auto_strategy: "least-used" as const,
      route_strategies: { coding: "context-optimized" as const },
    };

    expect(routeStrategyFor(config, "free/auto")).toBe("least-used");
    expect(routeStrategyFor(config, "freerouter/coding")).toBe("context-optimized");
    expect(routeStrategyFor(config, "freerouter/other")).toBe("priority");
    expect(routeStrategyFor(config, "alpha/small:free")).toBe("priority");
  });

  it("priority preserves configured order and sticks to the last successful target", () => {
    const runtime = new StrategyRuntimeState();
    expect(
      orderCandidates({
        strategy: "priority",
        routeKey: "free/auto",
        candidates,
        db,
        runtime,
      }).map((c) => c.canonical),
    ).toEqual(["alpha/small:free", "beta/medium:free", "alpha/large:free"]);

    runtime.recordSuccess("free/auto", mustAt(candidates, 1), candidates.length);
    expect(
      orderCandidates({
        strategy: "priority",
        routeKey: "free/auto",
        candidates,
        db,
        runtime,
      }).map((c) => c.canonical),
    ).toEqual(["beta/medium:free", "alpha/small:free", "alpha/large:free"]);
  });

  it("fill-first sticks to the first available target in order without reordering", () => {
    const runtime = new StrategyRuntimeState();
    runtime.recordSuccess("free/auto", mustAt(candidates, 1), candidates.length);
    expect(
      orderCandidates({
        strategy: "fill-first",
        routeKey: "free/auto",
        candidates,
        db,
        runtime,
      }).map((c) => c.canonical),
    ).toEqual(["alpha/small:free", "beta/medium:free", "alpha/large:free"]);
  });

  it("context-optimized places the largest known context window first", () => {
    const withUnknown = [makeCandidate(providerA, "unknown:free", null), ...candidates];
    expect(
      orderCandidates({
        strategy: "context-optimized",
        routeKey: "free/auto",
        candidates: withUnknown,
        db,
      }).map((c) => c.canonical),
    ).toEqual(["alpha/large:free", "beta/medium:free", "alpha/small:free", "alpha/unknown:free"]);
  });

  it("least-used picks the target with the fewest recent requests", () => {
    recordUsage(db, { provider: "alpha", modelId: "small:free", status: 200, latencyMs: 100 });
    recordUsage(db, { provider: "alpha", modelId: "small:free", status: 200, latencyMs: 100 });
    recordUsage(db, { provider: "beta", modelId: "medium:free", status: 200, latencyMs: 100 });

    expect(
      orderCandidates({
        strategy: "least-used",
        routeKey: "free/auto",
        candidates,
        db,
      }).map((c) => c.canonical),
    ).toEqual(["alpha/large:free", "beta/medium:free", "alpha/small:free"]);
  });

  it("lkgp puts the last known good model first, seeded from persisted usage", () => {
    recordUsage(db, {
      ts: "2026-11-29T10:00:00.000Z",
      provider: "alpha",
      modelId: "small:free",
      status: 200,
      latencyMs: 120,
    });
    recordUsage(db, {
      ts: "2026-11-29T10:01:00.000Z",
      provider: "beta",
      modelId: "medium:free",
      status: 200,
      latencyMs: 150,
    });
    recordUsage(db, {
      ts: "2026-11-29T10:02:00.000Z",
      provider: "alpha",
      modelId: "large:free",
      status: 500,
      latencyMs: 900,
    });

    const runtime = new StrategyRuntimeState();
    const initial = orderCandidates({
      strategy: "lkgp",
      routeKey: "free/auto",
      candidates,
      db,
      runtime,
      now: new Date("2026-11-29T10:05:00.000Z"),
    });
    expect(initial[0]?.canonical).toBe("beta/medium:free");

    runtime.recordSuccess("free/auto", mustAt(candidates, 2), candidates.length);
    const updated = orderCandidates({
      strategy: "lkgp",
      routeKey: "free/auto",
      candidates,
      db,
      runtime,
      now: new Date("2026-11-29T10:05:00.000Z"),
    });
    expect(updated[0]?.canonical).toBe("alpha/large:free");
  });

  it("round-robin rotates after three successes on the current target", () => {
    const runtime = new StrategyRuntimeState();

    const first = orderCandidates({
      strategy: "round-robin",
      routeKey: "free/auto",
      candidates,
      db,
      runtime,
    }).map((c) => c.canonical);
    expect(first).toEqual(["alpha/small:free", "beta/medium:free", "alpha/large:free"]);

    runtime.recordSuccess("free/auto", mustAt(candidates, 0), candidates.length);
    runtime.recordSuccess("free/auto", mustAt(candidates, 0), candidates.length);
    expect(
      orderCandidates({
        strategy: "round-robin",
        routeKey: "free/auto",
        candidates,
        db,
        runtime,
      })[0]?.canonical,
    ).toBe("alpha/small:free");

    // 3rd success advances the rotation to beta/medium:free.
    runtime.recordSuccess("free/auto", mustAt(candidates, 0), candidates.length);
    expect(
      orderCandidates({
        strategy: "round-robin",
        routeKey: "free/auto",
        candidates,
        db,
        runtime,
      }).map((c) => c.canonical),
    ).toEqual(["beta/medium:free", "alpha/large:free", "alpha/small:free"]);
  });

  it("strict-random deals each target first once before repeating", () => {
    const runtime = new StrategyRuntimeState();
    const leads = new Set<string>();
    for (let i = 0; i < candidates.length; i += 1) {
      const ordered = orderCandidates({
        strategy: "strict-random",
        routeKey: "free/auto",
        candidates,
        db,
        runtime,
        rng: () => 0.25,
      });
      if (ordered[0]) leads.add(ordered[0].canonical);
    }
    expect(leads.size).toBe(candidates.length);
  });

  it("random shuffles candidates deterministically with an injected rng", () => {
    const ordered = orderCandidates({
      strategy: "random",
      routeKey: "free/auto",
      candidates,
      db,
      rng: () => 0,
    });
    expect(ordered.map((c) => c.canonical)).toEqual([
      "beta/medium:free",
      "alpha/large:free",
      "alpha/small:free",
    ]);
  });

  it("p2c samples two targets and favors higher success rate / lower latency", () => {
    recordUsage(db, { provider: "alpha", modelId: "small:free", status: 500, latencyMs: 1_500 });
    recordUsage(db, { provider: "alpha", modelId: "large:free", status: 200, latencyMs: 120 });

    const seq = [0, 0.99];
    let idx = 0;
    const ordered = orderCandidates({
      strategy: "p2c",
      routeKey: "free/auto",
      candidates,
      db,
      rng: () => seq[idx++] ?? 0.5,
    });
    expect(ordered[0]?.canonical).toBe("alpha/large:free");
  });

  it("uses p2c-specific scoring when the route has only two targets", () => {
    const twoCandidates = [
      makeCandidate(providerA, "slow:free", 131_072, true),
      makeCandidate(providerB, "fast:free", null, false),
    ];
    recordUsage(db, {
      provider: "alpha",
      modelId: "slow:free",
      status: 200,
      latencyMs: 100_000,
      ts: "2026-11-29T10:00:00.000Z",
    });
    for (let i = 0; i < 10; i += 1) {
      recordUsage(db, {
        provider: "beta",
        modelId: "fast:free",
        status: i === 0 ? 500 : 200,
        latencyMs: 1,
        ts: `2026-11-29T10:0${i}:00.000Z`,
      });
    }

    const ordered = orderCandidates({
      strategy: "p2c",
      routeKey: "free/auto",
      candidates: twoCandidates,
      db,
      now: new Date("2026-11-29T10:10:00.000Z"),
    });
    expect(ordered[0]?.canonical).toBe("beta/fast:free");
  });

  it("auto scores candidates using live reliability, latency, context, and recent success", () => {
    recordUsage(db, { provider: "alpha", modelId: "small:free", status: 503, latencyMs: 3_000 });
    recordUsage(db, { provider: "alpha", modelId: "small:free", status: 503, latencyMs: 3_000 });
    recordUsage(db, { provider: "beta", modelId: "medium:free", status: 200, latencyMs: 2_000 });
    recordUsage(db, { provider: "alpha", modelId: "large:free", status: 200, latencyMs: 150 });

    const runtime = new StrategyRuntimeState();
    runtime.recordSuccess("free/auto", mustAt(candidates, 2), candidates.length);

    const ordered = orderCandidates({
      strategy: "auto",
      routeKey: "free/auto",
      candidates,
      db,
      runtime,
    });
    expect(ordered[0]?.canonical).toBe("alpha/large:free");
    expect(ordered[ordered.length - 1]?.canonical).toBe("alpha/small:free");
  });
});
