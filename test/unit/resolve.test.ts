import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../../src/config/schema";
import { resolveModel } from "../../src/gateway/resolve";
import type { Provider } from "../../src/registry/schema";
import { setCooldown } from "../../src/store/cooldowns";
import { openDatabase } from "../../src/store/db";
import { upsertModels } from "../../src/store/models";

let db: DatabaseSync;

const provider: Provider = {
  id: "mock",
  name: "Mock",
  base_url: "https://example.com/v1",
  api_style: "openai",
  auth: { type: "bearer" },
  models_endpoint: "/models",
  free_rule: { type: "suffix", value: ":free" },
  key_env: "MOCK_KEY",
};

const config: Config = {
  port: 8787,
  bind: "127.0.0.1",
  gateway_token: "fr_test_token",
  chain: [],
  auto_disabled: [],
  auto_strategy: "priority",
  disabled_providers: [],
  disabled_models: [],
  routes: {},
  route_strategies: {},
  sync_interval_hours: 6,
  log_level: "info",
  request_timeout_ms: 1_000,
  usage_retention_days: 90,
};

beforeEach(() => {
  db = openDatabase(":memory:");
  upsertModels(
    db,
    "mock",
    [
      { id: "chat:free", contextLength: 8_000, supportsTools: true },
      { id: "with/slash:free", contextLength: null, supportsTools: null },
    ],
    "2026-01-01T00:00:00.000Z",
  );
});

afterEach(() => {
  db.close();
});

describe("resolveModel", () => {
  it("resolves a direct provider/model", () => {
    const result = resolveModel(db, [provider], config, "mock/chat:free");

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.canonical).toBe("mock/chat:free");
      expect(result.value.model.model_id).toBe("chat:free");
    }
  });

  it("splits on the first slash only", () => {
    const result = resolveModel(db, [provider], config, "mock/with/slash:free");

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.provider.id).toBe("mock");
      expect(result.value.model.model_id).toBe("with/slash:free");
      expect(result.value.canonical).toBe("mock/with/slash:free");
    }
  });

  it("rejects the removed free/default alias", () => {
    const result = resolveModel(db, [provider], config, "free/default");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("Unknown reserved alias");
    }
  });

  it("resolves free/auto to all active enabled models when chain is empty, respecting auto_disabled and chain priority", () => {
    const defaultResult = resolveModel(db, [provider], config, "free/auto");
    expect(defaultResult.ok).toBe(true);
    if (defaultResult.ok) {
      expect(defaultResult.value.canonical).toBe("mock/chat:free");
    }

    const prioritizedResult = resolveModel(
      db,
      [provider],
      { ...config, chain: ["mock/with/slash:free"] },
      "free/auto",
    );
    expect(prioritizedResult.ok).toBe(true);
    if (prioritizedResult.ok) {
      expect(prioritizedResult.value.canonical).toBe("mock/with/slash:free");
    }

    const autoDisabledOnly = resolveModel(
      db,
      [provider],
      { ...config, auto_disabled: ["mock/chat:free"], chain: ["mock/chat:free"] },
      "free/auto",
    );
    expect(autoDisabledOnly.ok).toBe(true);
    if (autoDisabledOnly.ok) {
      expect(autoDisabledOnly.value.canonical).toBe("mock/with/slash:free");
    }

    // auto_disabled only excludes from free/auto; direct calls and custom routes still resolve it.
    const directResult = resolveModel(
      db,
      [provider],
      { ...config, auto_disabled: ["mock/chat:free"] },
      "mock/chat:free",
    );
    expect(directResult.ok).toBe(true);
  });

  it("rejects an unknown provider", () => {
    const result = resolveModel(db, [provider], config, "missing/chat:free");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("Unknown provider");
    }
  });

  it("rejects an unknown model and suggests a close match", () => {
    const result = resolveModel(db, [provider], config, "mock/chat");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("not in the cache");
      expect(result.message).toContain("mock/chat:free");
    }
  });

  it("rejects an id without a provider prefix", () => {
    const result = resolveModel(db, [provider], config, "chat:free");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("provider/model");
    }
  });

  it("resolves freerouter/<name> from config.routes", () => {
    const result = resolveModel(
      db,
      [provider],
      { ...config, routes: { coding: ["mock/chat:free"] } },
      "freerouter/coding",
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.canonical).toBe("mock/chat:free");
      expect(result.value.requested).toBe("freerouter/coding");
    }
  });

  it("rejects disabled models and disabled providers", () => {
    const disabledModel = resolveModel(
      db,
      [provider],
      { ...config, disabled_models: ["mock/chat:free"] },
      "mock/chat:free",
    );
    expect(disabledModel.ok).toBe(false);
    if (!disabledModel.ok) {
      expect(disabledModel.message).toContain("disabled");
    }

    const disabledProvider = resolveModel(
      db,
      [provider],
      { ...config, disabled_providers: ["mock"] },
      "mock/chat:free",
    );
    expect(disabledProvider.ok).toBe(false);
    if (!disabledProvider.ok) {
      expect(disabledProvider.message).toContain('Provider "mock" is disabled.');
    }
  });

  it("skips disabled entries when resolving free/auto and freerouter/<name>", () => {
    const autoResult = resolveModel(
      db,
      [provider],
      {
        ...config,
        disabled_models: ["mock/with/slash:free"],
        chain: ["mock/with/slash:free", "mock/chat:free"],
      },
      "free/auto",
    );
    expect(autoResult.ok).toBe(true);
    if (autoResult.ok) {
      expect(autoResult.value.canonical).toBe("mock/chat:free");
    }

    const routeResult = resolveModel(
      db,
      [provider],
      {
        ...config,
        disabled_models: ["mock/with/slash:free"],
        routes: { coding: ["mock/with/slash:free", "mock/chat:free"] },
      },
      "freerouter/coding",
    );
    expect(routeResult.ok).toBe(true);
    if (routeResult.ok) {
      expect(routeResult.value.canonical).toBe("mock/chat:free");
    }
  });

  it("rejects unconfigured freerouter/<name> routes", () => {
    const result = resolveModel(db, [provider], config, "freerouter/missing");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("freerouter/missing");
    }
  });

  it("skips cooling-down candidates for free/auto and freerouter/<name>", () => {
    setCooldown(db, "mock", "with/slash:free", 60, "rate_limit");

    const autoResult = resolveModel(
      db,
      [provider],
      { ...config, chain: ["mock/with/slash:free", "mock/chat:free"] },
      "free/auto",
    );
    expect(autoResult.ok).toBe(true);
    if (autoResult.ok) {
      expect(autoResult.value.canonical).toBe("mock/chat:free");
    }

    const routeResult = resolveModel(
      db,
      [provider],
      { ...config, routes: { coding: ["mock/with/slash:free", "mock/chat:free"] } },
      "freerouter/coding",
    );
    expect(routeResult.ok).toBe(true);
    if (routeResult.ok) {
      expect(routeResult.value.canonical).toBe("mock/chat:free");
    }

    setCooldown(db, "mock", "chat:free", 60, "rate_limit");
    const allCooling = resolveModel(
      db,
      [provider],
      { ...config, routes: { coding: ["mock/with/slash:free", "mock/chat:free"] } },
      "freerouter/coding",
    );
    expect(allCooling.ok).toBe(false);
    if (!allCooling.ok) {
      expect(allCooling.code).toBe("model_not_found");
    }
  });

  it("rejects free/auto when all models or its provider are disabled", () => {
    const modelDisabled = resolveModel(
      db,
      [provider],
      {
        ...config,
        chain: ["mock/chat:free"],
        disabled_models: ["mock/chat:free", "mock/with/slash:free"],
      },
      "free/auto",
    );
    expect(modelDisabled.ok).toBe(false);

    const providerDisabled = resolveModel(
      db,
      [provider],
      { ...config, chain: ["mock/chat:free"], disabled_providers: ["mock"] },
      "free/auto",
    );
    expect(providerDisabled.ok).toBe(false);
  });

  it("ignores Object.prototype keys in config.routes and keeps free/freerouter reserved", () => {
    const toStringResult = resolveModel(db, [provider], config, "freerouter/toString");
    expect(toStringResult.ok).toBe(false);

    const constructorResult = resolveModel(db, [provider], config, "freerouter/constructor");
    expect(constructorResult.ok).toBe(false);

    const rogueProvider: Provider = { ...provider, id: "freerouter" };
    upsertModels(
      db,
      "freerouter",
      [{ id: "coding", contextLength: 8000, supportsTools: true }],
      "2026-01-01T00:00:00.000Z",
    );
    const reservedResult = resolveModel(db, [provider, rogueProvider], config, "freerouter/coding");
    expect(reservedResult.ok).toBe(false);
  });

  it("omits disabled models from suggestions", () => {
    const result = resolveModel(
      db,
      [provider],
      { ...config, disabled_models: ["mock/chat:free"] },
      "mock/chat",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).not.toContain("mock/chat:free");
    }
  });
});
