import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSetupSession, type SetupPrompts } from "../../src/cli/commands/setup";
import { loadConfig, writeConfig } from "../../src/config/load";
import { createDefaultConfig } from "../../src/config/schema";
import { readStoredKeys, setStoredKey } from "../../src/keys/store";
import { loadProviders } from "../../src/registry/load";
import { writeUserProvider } from "../../src/registry/user-providers";
import { openDatabase } from "../../src/store/db";
import { upsertModels } from "../../src/store/models";

const CANCEL = Symbol("cancel");

function createScriptedPrompts(steps: Array<unknown>): {
  prompts: SetupPrompts;
  notes: string[];
  warnings: string[];
  outros: string[];
} {
  let index = 0;
  const next = () => {
    if (index >= steps.length) {
      throw new Error(`Scripted prompt exhausted at step ${index}`);
    }
    return steps[index++];
  };

  const notes: string[] = [];
  const warnings: string[] = [];
  const outros: string[] = [];

  const prompts: SetupPrompts = {
    intro: () => {},
    outro: (message) => {
      outros.push(message);
    },
    note: (message) => {
      notes.push(message);
    },
    warn: (message) => {
      warnings.push(message);
    },
    select: async () => next() as never,
    multiselect: async () => next() as never,
    text: async (options) => {
      const value = next();
      if (value !== CANCEL && options.validate) {
        const error = options.validate(String(value));
        if (error) {
          throw new Error(`Prompt validation failed: ${error}`);
        }
      }
      return value as never;
    },
    password: async (options) => {
      const value = next();
      if (value !== CANCEL && options.validate) {
        const error = options.validate(String(value));
        if (error) {
          throw new Error(`Prompt validation failed: ${error}`);
        }
      }
      return value as never;
    },
    confirm: async () => next() as never,
    isCancel: (value) => value === CANCEL,
  };

  return { prompts, notes, warnings, outros };
}

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-setup-cmd-"));
  process.env.FREEROUTER_HOME = home;
  process.env.FREEROUTER_KEY_STORE = "file";
  process.env.FREEROUTER_PASSPHRASE = "test-passphrase";
});

afterEach(async () => {
  delete process.env.FREEROUTER_HOME;
  delete process.env.FREEROUTER_KEY_STORE;
  delete process.env.FREEROUTER_PASSPHRASE;
  delete process.env.MY_LOCAL_ENV_KEY;
  await rm(home, { recursive: true, force: true });
});

describe("freerouter setup command", () => {
  it("rejects non-TTY execution with exit code 2 without touching disk", async () => {
    const initial = createDefaultConfig();
    await writeConfig(initial);

    await expect(
      runSetupSession({
        isTty: false,
      }),
    ).rejects.toMatchObject({
      exitCode: 2,
    });

    expect(await loadConfig()).toEqual(initial);
    expect(existsSync(join(home, "keys.enc"))).toBe(false);
  });

  it("cancels cleanly without writing staged changes to disk", async () => {
    const initial = createDefaultConfig();
    await writeConfig(initial);

    const { prompts } = createScriptedPrompts([
      "fallback", // toggles fallback in memory
      "compression", // read-only notice
      "cancel", // main menu cancel
      true, // confirm discard unsaved changes
    ]);

    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: false, cancelled: true });
    expect(await loadConfig()).toEqual(initial);
  });

  it("stages and commits provider, model, routing, and fallback edits end-to-end", async () => {
    const initial = createDefaultConfig();
    await writeConfig(initial);

    await writeUserProvider({
      id: "alpha",
      name: "Alpha",
      base_url: "https://alpha.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });
    await writeUserProvider({
      id: "beta",
      name: "Beta",
      base_url: "https://beta.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });

    const db = openDatabase();
    upsertModels(
      db,
      "alpha",
      [{ id: "a1:free", contextLength: 8192, supportsTools: true }],
      "2026-11-27T00:00:00Z",
    );
    upsertModels(
      db,
      "beta",
      [
        { id: "m1:free", contextLength: 8192, supportsTools: true },
        { id: "m2:free", contextLength: 16384, supportsTools: true },
      ],
      "2026-11-27T00:00:00Z",
    );
    db.close();

    const { prompts, notes } = createScriptedPrompts([
      // 1. Add custom provider
      "providers",
      "add",
      "myprov",
      "My Provider",
      "https://myprov.example.com/v1",
      "suffix",
      ":free",
      "", // no key_env
      "sk-myprov-secret",
      // Disable alpha locally
      "provider:alpha",
      "toggle",
      "back",
      "back",
      // 2. Models: disable beta/m1:free and set default beta/m2:free
      "models",
      "toggle_disabled",
      ["beta/m1:free"],
      "set_default",
      "beta/m2:free",
      "back",
      // 3. Routing: set chain and create custom route freerouter/coding
      "routing",
      "chain",
      "add",
      "beta/m2:free",
      "back",
      "create_route",
      "coding",
      "add",
      "beta/m2:free",
      "back",
      "back",
      // 4. Toggle fallback and view compression notice
      "fallback",
      "compression",
      // 5. Save and exit
      "save",
    ]);

    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: true, cancelled: false });
    expect(notes.some((entry) => entry.includes("not implemented"))).toBe(true);

    const saved = await loadConfig();
    expect(saved.disabled_providers).toEqual(["alpha"]);
    expect(saved.disabled_models).toEqual(["beta/m1:free"]);
    expect(saved.default_model).toBe("beta/m2:free");
    expect(saved.chain).toEqual(["beta/m2:free"]);
    expect(saved.routes).toEqual({ coding: ["beta/m2:free"] });
    expect(saved.fallback).toBe(true);
    expect("compression" in (saved as Record<string, unknown>)).toBe(false);

    const stored = await readStoredKeys(["myprov"]);
    expect(stored.get("myprov")?.key).toBe("sk-myprov-secret");

    const { providers } = await loadProviders();
    expect(providers.some((provider) => provider.id === "myprov")).toBe(true);
  });

  it("deletes user provider override and stored key on confirmation and warns on active key_env", async () => {
    const initial = createDefaultConfig();
    await writeConfig(initial);
    process.env.MY_LOCAL_ENV_KEY = "env-secret";

    await writeUserProvider({
      id: "myprov",
      name: "My Prov",
      base_url: "https://myprov.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "price_zero" },
      key_env: "MY_LOCAL_ENV_KEY",
    });
    await setStoredKey("myprov", "sk-stored-myprov");

    const { prompts, warnings } = createScriptedPrompts([
      "providers",
      "provider:myprov",
      "remove",
      "delete",
      true, // confirm deletion
      "back", // back from providers menu (provider gone)
      "save",
    ]);

    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: true, cancelled: false });
    expect(warnings.some((entry) => entry.includes("MY_LOCAL_ENV_KEY"))).toBe(true);

    expect(existsSync(join(home, "providers", "myprov.yaml"))).toBe(false);
    const stored = await readStoredKeys(["myprov"]);
    expect(stored.get("myprov")).toBeUndefined();
  });

  it("rejects reserved provider IDs and non-http(s) URLs in prompt validation", async () => {
    await writeConfig(createDefaultConfig());

    const reservedPrompts = createScriptedPrompts(["providers", "add", "freerouter"]);
    await expect(
      runSetupSession({ isTty: true, prompts: reservedPrompts.prompts }),
    ).rejects.toThrow("reserved");

    const badUrlPrompts = createScriptedPrompts([
      "providers",
      "add",
      "validprov",
      "Valid Provider",
      "ftp://invalid.example.com/v1",
    ]);
    await expect(runSetupSession({ isTty: true, prompts: badUrlPrompts.prompts })).rejects.toThrow(
      "http(s)",
    );
  });

  it("cancels cleanly mid-submenu via Ctrl+C sentinel and works when config.yaml is missing", async () => {
    const { prompts } = createScriptedPrompts(["providers", "add", CANCEL]);
    const result = await runSetupSession({ isTty: true, prompts });

    expect(result).toEqual({ saved: false, cancelled: true });
    expect(existsSync(join(home, "config.yaml"))).toBe(false);
  });

  it("warns when updating stored key if key_env is active and supports route reordering and deletion", async () => {
    await writeConfig({
      ...createDefaultConfig(),
      routes: { coding: ["beta/m1:free", "beta/m2:free"] },
    });
    process.env.MY_LOCAL_ENV_KEY = "env-secret";

    await writeUserProvider({
      id: "beta",
      name: "Beta",
      base_url: "https://beta.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
      key_env: "MY_LOCAL_ENV_KEY",
    });

    const db = openDatabase();
    upsertModels(
      db,
      "beta",
      [
        { id: "m1:free", contextLength: 8192, supportsTools: true },
        { id: "m2:free", contextLength: 8192, supportsTools: true },
      ],
      "2026-11-27T00:00:00Z",
    );
    db.close();

    const { prompts, warnings } = createScriptedPrompts([
      "providers",
      "provider:beta",
      "key",
      "sk-new-beta",
      "back",
      "back",
      "routing",
      "route:coding",
      "move_up",
      "1", // move beta/m2:free up to index 0
      "back",
      "create_route",
      "temp",
      "add",
      "beta/m1:free",
      "back",
      "route:temp",
      "delete_route",
      "back",
      "save",
    ]);

    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: true, cancelled: false });
    expect(warnings.some((entry) => entry.includes("MY_LOCAL_ENV_KEY"))).toBe(true);

    const saved = await loadConfig();
    expect(saved.routes).toEqual({ coding: ["beta/m2:free", "beta/m1:free"] });
  });
});
