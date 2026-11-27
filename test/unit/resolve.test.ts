import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../../src/config/schema";
import { resolveModel } from "../../src/gateway/resolve";
import type { Provider } from "../../src/registry/schema";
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
  sync_interval_hours: 6,
  log_level: "info",
  fallback: false,
  request_timeout_ms: 1_000,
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

  it("resolves free/default from the configured default model", () => {
    const result = resolveModel(
      db,
      [provider],
      { ...config, default_model: "mock/chat:free" },
      "free/default",
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.canonical).toBe("mock/chat:free");
    }
  });

  it("resolves free/auto from the first chain entry", () => {
    const result = resolveModel(
      db,
      [provider],
      { ...config, chain: ["mock/chat:free"] },
      "free/auto",
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.canonical).toBe("mock/chat:free");
    }
  });

  it("explains when no default model is configured", () => {
    const result = resolveModel(db, [provider], config, "free/default");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("No default model set");
    }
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
});
