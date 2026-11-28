import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, writeConfig } from "../../src/config/load";
import { createDefaultConfig } from "../../src/config/schema";
import { readStoredKeys, setStoredKey } from "../../src/keys/store";
import { loadProviders } from "../../src/registry/load";
import type { Provider } from "../../src/registry/schema";
import { commitSetupState } from "../../src/setup/commit";
import {
  createSetupState,
  deleteNamedRoute,
  effectiveProviders,
  hasUnsavedChanges,
  setAutoChain,
  setDefaultModel,
  setNamedRoute,
  stageProviderAdd,
  stageProviderDelete,
  stageProviderKey,
  stageProviderModels,
  toggleFallback,
  toggleModelDisabled,
  toggleProviderDisabled,
} from "../../src/setup/state";
import { openDatabase } from "../../src/store/db";
import { listModels } from "../../src/store/models";

let home: string;
let userDir: string;

const baseProvider: Provider = {
  id: "alpha",
  name: "Alpha",
  base_url: "https://alpha.example.com/v1",
  api_style: "openai",
  auth: { type: "bearer" },
  models_endpoint: "/models",
  free_rule: { type: "suffix", value: ":free" },
  key_env: "ALPHA_API_KEY",
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-setup-"));
  userDir = join(home, "providers");
  process.env.FREEROUTER_HOME = home;
  process.env.FREEROUTER_KEY_STORE = "file";
  process.env.FREEROUTER_PASSPHRASE = "test-passphrase";
});

afterEach(async () => {
  delete process.env.FREEROUTER_HOME;
  delete process.env.FREEROUTER_KEY_STORE;
  delete process.env.FREEROUTER_PASSPHRASE;
  await rm(home, { recursive: true, force: true });
});

describe("setup state and commit", () => {
  it("tracks staged mutations in memory without touching disk until commit", async () => {
    const initial = createDefaultConfig();
    await writeConfig(initial);

    const state = createSetupState({
      config: initial,
      providers: [baseProvider],
    });
    expect(hasUnsavedChanges(state)).toBe(false);

    toggleProviderDisabled(state, "alpha");
    toggleModelDisabled(state, "alpha/foo:free");
    setDefaultModel(state, "alpha/bar:free");
    setAutoChain(state, ["alpha/bar:free"]);
    setNamedRoute(state, "coding", ["alpha/bar:free"]);
    toggleFallback(state);

    const custom: Provider = {
      id: "mycustom",
      name: "My Custom",
      base_url: "https://custom.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "price_zero" },
    };
    stageProviderAdd(state, custom, "sk-custom-key");
    stageProviderKey(state, "alpha", "sk-alpha-key");

    expect(hasUnsavedChanges(state)).toBe(true);
    expect(effectiveProviders(state).map((p) => p.id)).toEqual(["alpha", "mycustom"]);

    // Cancellation: disk remains completely unchanged before commitSetupState.
    expect(await loadConfig()).toEqual(initial);
    expect(existsSync(join(home, "keys.enc"))).toBe(false);
    expect(existsSync(join(userDir, "mycustom.yaml"))).toBe(false);

    // Now delete named route and verify commit persists remaining changes.
    deleteNamedRoute(state, "coding");
    setNamedRoute(state, "gpt6", ["mycustom/gpt6"]);

    await commitSetupState(state, { userDir });

    const persisted = await loadConfig();
    expect(persisted.disabled_providers).toEqual(["alpha"]);
    expect(persisted.disabled_models).toEqual(["alpha/foo:free"]);
    expect(persisted.default_model).toBe("alpha/bar:free");
    expect(persisted.chain).toEqual(["alpha/bar:free"]);
    expect(persisted.routes).toEqual({ gpt6: ["mycustom/gpt6"] });
    expect(persisted.fallback).toBe(true);

    const stored = await readStoredKeys(["alpha", "mycustom"]);
    expect(stored.get("alpha")?.key).toBe("sk-alpha-key");
    expect(stored.get("mycustom")?.key).toBe("sk-custom-key");

    const loaded = await loadProviders({ shippedDir: join(home, "empty-shipped"), userDir });
    expect(loaded.providers.map((p) => p.id)).toEqual(["mycustom"]);
  });

  it("rolls back user YAML files and keys when config write fails during commit", async () => {
    const initial = createDefaultConfig();
    await writeConfig(initial);
    await setStoredKey("alpha", "sk-original-alpha");

    await import("node:fs/promises").then(({ mkdir }) => mkdir(userDir, { recursive: true }));
    const existingYaml = [
      "id: alpha",
      "name: Existing Alpha Override",
      "base_url: https://alpha.example.com/v1",
      "api_style: openai",
      "auth:",
      "  type: bearer",
      "models_endpoint: /models",
      "free_rule:",
      "  type: suffix",
      "  value: ':free'",
    ].join("\n");
    await writeFile(join(userDir, "alpha-override.yml"), existingYaml, "utf8");

    const state = createSetupState({
      config: initial,
      providers: [baseProvider],
      userProviderIds: new Set(["alpha"]),
    });

    stageProviderDelete(state, "alpha");
    stageProviderAdd(
      state,
      {
        id: "newprov",
        name: "New Prov",
        base_url: "https://new.example.com/v1",
        api_style: "openai",
        auth: { type: "bearer" },
        models_endpoint: "/models",
        free_rule: { type: "price_zero" },
      },
      "sk-new-prov",
    );
    toggleFallback(state, true);

    await expect(
      commitSetupState(state, {
        userDir,
        writeConfigFn: async () => {
          throw new Error("simulated write failure");
        },
      }),
    ).rejects.toThrow("simulated write failure");

    // Existing override YAML is restored, newly added YAML is gone.
    expect(await readFile(join(userDir, "alpha-override.yml"), "utf8")).toBe(existingYaml);
    expect(existsSync(join(userDir, "newprov.yaml"))).toBe(false);

    // Keys and config remain at initial state.
    const stored = await readStoredKeys(["alpha", "newprov"]);
    expect(stored.get("alpha")?.key).toBe("sk-original-alpha");
    expect(stored.get("newprov")).toBeUndefined();
    expect(await loadConfig()).toEqual(initial);
  });

  it("rejects reserved provider IDs during commit before mutating keys or disk", async () => {
    const initial = createDefaultConfig();
    await writeConfig(initial);

    const state = createSetupState({
      config: initial,
      providers: [baseProvider],
    });
    stageProviderAdd(
      state,
      {
        id: "freerouter",
        name: "Reserved",
        base_url: "https://reserved.example.com/v1",
        api_style: "openai",
        auth: { type: "bearer" },
        models_endpoint: "/models",
        free_rule: { type: "price_zero" },
      },
      "sk-reserved",
    );

    await expect(commitSetupState(state, { userDir })).rejects.toThrow("reserved");
    expect(existsSync(join(home, "keys.enc"))).toBe(false);
    expect(existsSync(join(userDir, "freerouter.yaml"))).toBe(false);
  });

  it("keeps shipped provider visible when its user override deletion is staged", () => {
    const state = createSetupState({
      config: createDefaultConfig(),
      providers: [baseProvider],
      shippedProviderIds: new Set(["alpha"]),
      userProviderIds: new Set(["alpha"]),
    });

    stageProviderDelete(state, "alpha");
    expect(effectiveProviders(state).map((p) => p.id)).toEqual(["alpha"]);
  });

  it("replaces non-canonical user YAML when a provider is deleted and re-added in one session", async () => {
    const initial = createDefaultConfig();
    await writeConfig(initial);
    await import("node:fs/promises").then(({ mkdir }) => mkdir(userDir, { recursive: true }));
    const oldPath = join(userDir, "custom-alias.yml");
    await writeFile(
      oldPath,
      [
        "id: mycustom",
        "name: Old Name",
        "base_url: https://old.example.com/v1",
        "api_style: openai",
        "auth:",
        "  type: bearer",
        "models_endpoint: /models",
        "free_rule:",
        "  type: price_zero",
      ].join("\n"),
      "utf8",
    );

    const state = createSetupState({
      config: initial,
      providers: [
        {
          id: "mycustom",
          name: "Old Name",
          base_url: "https://old.example.com/v1",
          api_style: "openai",
          auth: { type: "bearer" },
          models_endpoint: "/models",
          free_rule: { type: "price_zero" },
        },
      ],
      userProviderIds: new Set(["mycustom"]),
    });

    stageProviderDelete(state, "mycustom");
    stageProviderAdd(state, {
      id: "mycustom",
      name: "New Name",
      base_url: "https://new.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "price_zero" },
    });

    await commitSetupState(state, { userDir });
    expect(existsSync(oldPath)).toBe(false);
    expect(existsSync(join(userDir, "mycustom.yaml"))).toBe(true);
  });

  it("stages synced models in memory and persists them to SQLite only on commit", async () => {
    const initial = createDefaultConfig();
    await writeConfig(initial);

    const state = createSetupState({
      config: initial,
      providers: [baseProvider],
    });

    stageProviderModels(state, "alpha", [
      { id: "fast:free", contextLength: 32768, supportsTools: true },
    ]);
    expect(hasUnsavedChanges(state)).toBe(true);

    // Before commit, cache.db does not exist yet.
    expect(existsSync(join(home, "cache.db"))).toBe(false);

    await commitSetupState(state, { userDir });

    const db = openDatabase();
    try {
      const cached = listModels(db, { provider: "alpha" });
      expect(cached.map((m) => m.model_id)).toEqual(["fast:free"]);
    } finally {
      db.close();
    }
  });

  it("drops staged synced models if the provider is deleted before commit", async () => {
    const initial = createDefaultConfig();
    await writeConfig(initial);

    const state = createSetupState({
      config: initial,
      providers: [baseProvider],
      userProviderIds: new Set(["alpha"]),
    });

    stageProviderModels(state, "alpha", [
      { id: "fast:free", contextLength: 32768, supportsTools: true },
    ]);
    stageProviderDelete(state, "alpha");

    await commitSetupState(state, { userDir });

    const db = openDatabase();
    try {
      expect(listModels(db, { provider: "alpha" })).toEqual([]);
    } finally {
      db.close();
    }
  });
});
