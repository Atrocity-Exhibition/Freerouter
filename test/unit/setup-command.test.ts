import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runSetupSession,
  type SelectOption,
  type SetupPrompts,
  selectWithArrows,
} from "../../src/cli/commands/setup";
import { loadConfig, writeConfig } from "../../src/config/load";
import { createDefaultConfig } from "../../src/config/schema";
import { readStoredKeys, setStoredKey } from "../../src/keys/store";
import { loadProviders } from "../../src/registry/load";
import { writeUserProvider } from "../../src/registry/user-providers";
import type {
  ModelPickerFn,
  ModelPickerOptions,
  ModelPickerResult,
} from "../../src/setup/model-picker";
import { openDatabase } from "../../src/store/db";
import { listModels, upsertModels } from "../../src/store/models";

const CANCEL = Symbol("cancel");
const BACK = Symbol("back");

function createScriptedPrompts(steps: Array<unknown>): {
  prompts: SetupPrompts;
  notes: string[];
  warnings: string[];
  errors: string[];
  outros: string[];
  progressEvents: string[];
  selectOptionSnapshots: Array<{ message: string; options: SelectOption<unknown>[] }>;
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
  const errors: string[] = [];
  const outros: string[] = [];
  const progressEvents: string[] = [];
  const selectOptionSnapshots: Array<{ message: string; options: SelectOption<unknown>[] }> = [];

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
    error: (message) => {
      errors.push(message);
    },
    select: async (options) => {
      selectOptionSnapshots.push({
        message: options.message,
        options: options.options as SelectOption<unknown>[],
      });
      return next() as never;
    },
    multiselect: async () => next() as never,
    text: async (options) => {
      const value = next();
      if (value !== CANCEL && value !== BACK && options.validate) {
        const error = options.validate(String(value));
        if (error) {
          throw new Error(`Prompt validation failed: ${error}`);
        }
      }
      return value as never;
    },
    password: async (options) => {
      const value = next();
      if (value !== CANCEL && value !== BACK && options.validate) {
        const error = options.validate(String(value));
        if (error) {
          throw new Error(`Prompt validation failed: ${error}`);
        }
      }
      return value as never;
    },
    confirm: async () => next() as never,
    progress: () => ({
      start: (message) => {
        if (message) progressEvents.push(`start:${message}`);
      },
      advance: (step, message) => {
        progressEvents.push(`advance:${step ?? 1}:${message ?? ""}`);
      },
      stop: (message) => {
        if (message) progressEvents.push(`stop:${message}`);
      },
    }),
    isCancel: (value) => value === CANCEL,
    isBack: (value) => value === BACK,
  };

  return { prompts, notes, warnings, errors, outros, progressEvents, selectOptionSnapshots };
}

function createScriptedModelPicker(result: ModelPickerResult): {
  modelPicker: ModelPickerFn;
  calls: ModelPickerOptions[];
} {
  const calls: ModelPickerOptions[] = [];
  return {
    modelPicker: async (options) => {
      calls.push(options);
      return result;
    },
    calls,
  };
}

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-setup-cmd-"));
  process.env.FREEROUTER_HOME = home;
  process.env.FREEROUTER_KEY_STORE = "file";
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.FREEROUTER_HOME;
  delete process.env.FREEROUTER_KEY_STORE;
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
    expect(existsSync(join(home, "keys.json"))).toBe(false);
  });

  it("exits cleanly without touching disk when no changes are made", async () => {
    const initial = createDefaultConfig();
    await writeConfig(initial);

    const { prompts, selectOptionSnapshots } = createScriptedPrompts([
      "compression", // read-only notice
      "exit", // main menu exit
    ]);

    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: false, cancelled: false });
    expect(await loadConfig()).toEqual(initial);

    const mainMenu = selectOptionSnapshots.find(
      (s) => s.message === "Select configuration section",
    );
    const values = mainMenu?.options.map((o) => o.value) ?? [];
    expect(values).toContain("exit");
    expect(values).not.toContain("save");
    expect(values).not.toContain("cancel");
  });

  it("applies provider, model, routing, and fallback edits in real time", async () => {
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
      // 2. Models: picker disables beta/m1:free and sets beta/m2:free as primary
      "models",
      // 3. Routing: create a custom route and build the free/auto list
      "routing",
      "custom",
      "create",
      "coding",
      "list",
      "add",
      "beta/m2:free",
      "back",
      "back",
      "back",
      "auto",
      "back",
      "back",
      "compression",
      // 4. Exit (settings are already applied)
      "exit",
    ]);

    const { modelPicker, calls: pickerCalls } = createScriptedModelPicker({
      cancelled: false,
      disabled: ["beta/m1:free"],
    });

    const result = await runSetupSession({
      isTty: true,
      prompts,
      modelPicker,
      fetchModelsFn: async () => [],
    });
    expect(result).toEqual({ saved: true, cancelled: false });
    expect(notes.some((entry) => entry.includes("not implemented"))).toBe(true);
    expect(pickerCalls).toHaveLength(1);
    expect(pickerCalls[0]?.models).toEqual(["alpha/a1:free", "beta/m1:free", "beta/m2:free"]);
    expect(pickerCalls[0]?.disabled).toEqual([]);

    const saved = await loadConfig();
    expect(saved.disabled_providers).toEqual(["alpha"]);
    expect(saved.disabled_models).toEqual(["beta/m1:free"]);
    expect(saved.chain).toEqual([]);
    expect(saved.routes).toEqual({ coding: ["beta/m2:free"] });
    expect("compression" in (saved as Record<string, unknown>)).toBe(false);

    const stored = await readStoredKeys(["myprov"]);
    expect(stored.get("myprov")?.key).toBe("sk-myprov-secret");

    const { providers } = await loadProviders();
    expect(providers.some((provider) => provider.id === "myprov")).toBe(true);
  });

  it("preserves existing auto chain when editing disabled models in the model picker", async () => {
    await writeConfig({
      ...createDefaultConfig(),
      chain: ["alpha/fast:free", "alpha/backup:free"],
    });
    await writeUserProvider({
      id: "alpha",
      name: "Alpha",
      base_url: "https://alpha.example.com/v1",
      api_style: "openai",
      auth: { type: "none" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });
    const db = openDatabase();
    upsertModels(
      db,
      "alpha",
      [
        { id: "fast:free", contextLength: 8192, supportsTools: true },
        { id: "backup:free", contextLength: 8192, supportsTools: true },
      ],
      "2026-11-29T00:00:00Z",
    );
    db.close();

    const { prompts } = createScriptedPrompts(["models", "exit"]);
    const picker = createScriptedModelPicker({
      cancelled: false,
      disabled: ["alpha/backup:free"],
    });

    await runSetupSession({ isTty: true, prompts, modelPicker: picker.modelPicker });

    const saved = await loadConfig();
    expect(saved.disabled_models).toEqual(["alpha/backup:free"]);
    expect(saved.chain).toEqual(["alpha/fast:free", "alpha/backup:free"]);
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
      "exit",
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
      "custom",
      "route:coding",
      "list",
      "reorder",
      "back", // save the list
      "back", // back from the route menu
      "create",
      "temp",
      "list",
      "add",
      "beta/m1:free",
      "back", // save the list
      "delete", // delete the temporary route
      "back", // back from custom routes
      "back", // back from routing
      "exit",
    ]);

    const result = await runSetupSession({
      isTty: true,
      prompts,
      fetchModelsFn: async () => [],
      orderPicker: async ({ models, onChange }) => {
        const reordered = [...models].reverse();
        await onChange?.(reordered);
        return { cancelled: false, list: reordered };
      },
    });
    expect(result).toEqual({ saved: true, cancelled: false });
    expect(warnings.some((entry) => entry.includes("MY_LOCAL_ENV_KEY"))).toBe(true);

    const saved = await loadConfig();
    expect(saved.routes).toEqual({ coding: ["beta/m2:free", "beta/m1:free"] });
  });

  it("omits provider status hints in the providers list and puts Set / replace API key first in provider actions", async () => {
    await writeConfig(createDefaultConfig());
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
    await setStoredKey("alpha", "sk-alpha-1234");

    const { prompts, selectOptionSnapshots } = createScriptedPrompts([
      "providers",
      "provider:alpha",
      "back",
      "back",
      "exit",
    ]);

    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: false, cancelled: false });

    const providerSelect = selectOptionSnapshots.find((s) => s.message === "Configure providers");
    expect(providerSelect).toBeDefined();
    const alphaOpt = providerSelect?.options.find((o) => o.value === "provider:alpha");
    const betaOpt = providerSelect?.options.find((o) => o.value === "provider:beta");
    expect(alphaOpt?.label).toContain("[configured]");
    expect(betaOpt?.label).not.toContain("[configured]");
    expect(alphaOpt?.hint).toBeUndefined();
    expect(betaOpt?.hint).toBeUndefined();

    const singleProviderSelect = selectOptionSnapshots.find(
      (s) => s.message === "Manage provider: alpha (Alpha)",
    );
    expect(singleProviderSelect?.options.map((o) => o.value)).toEqual([
      "key",
      "toggle",
      "sync",
      "remove",
      "back",
    ]);
  });

  it("keeps setup running with an error notice if a real-time write fails and saves on retry", async () => {
    await writeConfig({
      ...createDefaultConfig(),
      routes: { coding: ["alpha/m1:free"] },
    });

    const { prompts, errors } = createScriptedPrompts([
      "routing",
      "custom",
      "route:coding",
      "list",
      "clear", // attempt 1: fails -> error notice
      "clear", // attempt 2: succeeds
      "back", // save -> attempt 3
      "back",
      "back",
      "back",
      "exit",
    ]);

    let attempts = 0;
    const result = await runSetupSession({
      isTty: true,
      prompts,
      commitOptions: {
        writeConfigFn: async (cfg) => {
          attempts++;
          if (attempts === 1) {
            throw new Error("The disk is full.");
          }
          await writeConfig(cfg);
        },
      },
    });

    expect(result).toEqual({ saved: true, cancelled: false });
    expect(attempts).toBe(3);
    expect(errors.some((e) => e.includes("disk is full"))).toBe(true);
  });

  it("auto-syncs and persists free models and keys immediately upon entering an API key", async () => {
    await writeConfig(createDefaultConfig());
    await writeUserProvider({
      id: "alpha",
      name: "Alpha",
      base_url: "https://alpha.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });

    const syncedModels = [
      { id: "fast:free", contextLength: 8192, supportsTools: true },
      { id: "paid-pro", contextLength: 8192, supportsTools: true },
    ];

    const liveRun = createScriptedPrompts([
      "providers",
      "provider:alpha",
      "key",
      "sk-alpha-new",
      "back",
      "back",
      "models",
      "exit",
    ]);
    const livePicker = createScriptedModelPicker({
      cancelled: false,
      disabled: [],
    });

    const saved = await runSetupSession({
      isTty: true,
      prompts: liveRun.prompts,
      modelPicker: async (opts) => {
        // Key and synced models must already be persisted before leaving setup.
        const storedBeforeExit = await readStoredKeys(["alpha"]);
        expect(storedBeforeExit.get("alpha")?.key).toBe("sk-alpha-new");
        const dbBeforeExit = openDatabase();
        expect(listModels(dbBeforeExit).map((m) => `${m.provider}/${m.model_id}`)).toEqual([
          "alpha/fast:free",
        ]);
        dbBeforeExit.close();
        return livePicker.modelPicker(opts);
      },
      fetchModelsFn: async () => syncedModels,
    });
    expect(saved).toEqual({ saved: true, cancelled: false });
    expect((await loadConfig()).disabled_models).toEqual([]);

    const dbAfterSave = openDatabase();
    const persisted = listModels(dbAfterSave);
    dbAfterSave.close();
    expect(persisted.map((m) => `${m.provider}/${m.model_id}`)).toEqual(["alpha/fast:free"]);
  });

  it("warns and stays in setup if auto-sync fails after entering an API key", async () => {
    await writeConfig(createDefaultConfig());
    await writeUserProvider({
      id: "alpha",
      name: "Alpha",
      base_url: "https://alpha.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });

    const { prompts, warnings } = createScriptedPrompts([
      "providers",
      "provider:alpha",
      "key",
      "sk-alpha-new",
      "back",
      "back",
      "exit",
    ]);

    const result = await runSetupSession({
      isTty: true,
      prompts,
      fetchModelsFn: async () => {
        throw new Error("HTTP 401 unauthorized");
      },
    });
    expect(result).toEqual({ saved: true, cancelled: false });
    expect(warnings.some((w) => w.includes("Auto-sync") && w.includes("401"))).toBe(true);
    expect((await readStoredKeys(["alpha"])).get("alpha")?.key).toBe("sk-alpha-new");
  });

  it("supports right arrow to select and left arrow to go back in selectWithArrows", async () => {
    const inputRight = new PassThrough();
    const outputRight = new PassThrough();
    const promiseRight = selectWithArrows(
      {
        message: "Pick",
        options: [
          { value: "one", label: "One" },
          { value: "two", label: "Two" },
        ],
        backValue: "back",
      },
      { input: inputRight, output: outputRight },
    );
    setTimeout(() => {
      inputRight.write("\x1b[B"); // down to Two
      inputRight.write("\x1b[C"); // right -> Enter
    }, 20);
    await expect(promiseRight).resolves.toBe("two");

    const inputLeft = new PassThrough();
    const outputLeft = new PassThrough();
    const promiseLeft = selectWithArrows(
      {
        message: "Pick",
        options: [
          { value: "one", label: "One" },
          { value: "back", label: "Back" },
        ],
        backValue: "back",
      },
      { input: inputLeft, output: outputLeft },
    );
    setTimeout(() => {
      inputLeft.write("\x1b[D"); // left -> backValue
    }, 20);
    await expect(promiseLeft).resolves.toBe("back");

    const inputRootLeft = new PassThrough();
    const outputRootLeft = new PassThrough();
    const promiseRootLeft = selectWithArrows(
      {
        message: "Root",
        options: [{ value: "one", label: "One" }],
      },
      { input: inputRootLeft, output: outputRootLeft },
    );
    setTimeout(() => {
      inputRootLeft.write("\x1b[D"); // ignored because no backValue
      inputRootLeft.write("\x1b[C"); // right -> One
    }, 20);
    await expect(promiseRootLeft).resolves.toBe("one");
  });

  it("maps Escape to backValue on submenus and ignores Escape on root menus (only Ctrl+C cancels)", async () => {
    const inputSub = new PassThrough();
    const outputSub = new PassThrough();
    const promiseSub = selectWithArrows(
      {
        message: "Submenu",
        options: [
          { value: "one", label: "One" },
          { value: "back", label: "Back" },
        ],
        backValue: "back",
      },
      { input: inputSub, output: outputSub },
    );
    setTimeout(() => {
      inputSub.write("\x1b");
    }, 20);
    await expect(promiseSub).resolves.toBe("back");

    const inputRoot = new PassThrough();
    const outputRoot = new PassThrough();
    const promiseRoot = selectWithArrows(
      {
        message: "Root",
        options: [{ value: "one", label: "One" }],
      },
      { input: inputRoot, output: outputRoot },
    );
    setTimeout(() => {
      inputRoot.write("\x1b"); // ignored on root menu
    }, 20);
    setTimeout(() => {
      inputRoot.write("\r"); // select One instead of cancelling
    }, 100);
    await expect(promiseRoot).resolves.toBe("one");

    const inputCtrlC = new PassThrough();
    const outputCtrlC = new PassThrough();
    const promiseCtrlC = selectWithArrows(
      {
        message: "Submenu",
        options: [
          { value: "one", label: "One" },
          { value: "back", label: "Back" },
        ],
        backValue: "back",
      },
      { input: inputCtrlC, output: outputCtrlC },
    );
    setTimeout(() => {
      inputCtrlC.write("\x03");
    }, 20);
    const ctrlCResult = await promiseCtrlC;
    expect(typeof ctrlCResult).toBe("symbol");
  });

  it("treats Escape/back sentinel in subprompts as going back and only Ctrl+C as quitting setup", async () => {
    await writeConfig(createDefaultConfig());
    const { prompts } = createScriptedPrompts([
      "providers",
      "add",
      BACK, // Escape during Add custom provider returns to Configure providers
      "back", // Back to main menu
      "routing",
      "custom",
      "create",
      BACK, // Escape during Create custom route returns to Custom routes
      "back",
      "back",
      "exit",
    ]);

    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: false, cancelled: false });
  });

  it("resumes shared input stream across consecutive selectWithArrows prompts", async () => {
    const sharedInput = new PassThrough();
    const output = new PassThrough();

    const first = selectWithArrows(
      {
        message: "First",
        options: [{ value: "a", label: "A" }],
      },
      { input: sharedInput, output },
    );
    setTimeout(() => {
      sharedInput.write("\r");
    }, 20);
    await expect(first).resolves.toBe("a");

    const second = selectWithArrows(
      {
        message: "Second",
        options: [{ value: "b", label: "B" }],
      },
      { input: sharedInput, output },
    );
    expect(sharedInput.isPaused()).toBe(false);
    setTimeout(() => {
      sharedInput.write("\r");
    }, 20);
    await expect(second).resolves.toBe("b");
  });

  it("clears screen between menus and preserves notices after redraw", async () => {
    await writeConfig(createDefaultConfig());

    const events: string[] = [];
    const { prompts } = createScriptedPrompts([
      "providers",
      "back",
      "providers",
      "back",
      "compression",
      "exit",
    ]);

    const origIntro = prompts.intro;
    const origNote = prompts.note;
    const origSelect = prompts.select;
    prompts.clearScreen = () => {
      events.push("clear");
    };
    prompts.intro = (title) => {
      events.push(`intro:${title}`);
      origIntro(title);
    };
    prompts.note = (message, title) => {
      events.push(`note:${message}`);
      origNote(message, title);
    };
    prompts.select = async (options) => {
      events.push(`select:${options.message}`);
      return origSelect(options);
    };

    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: false, cancelled: false });

    const clears = events.filter((e) => e === "clear").length;
    const intros = events.filter((e) => e.startsWith("intro:")).length;
    expect(clears).toBeGreaterThanOrEqual(5);
    expect(intros).toBe(clears);

    const compressionNoteIdx = events.findIndex((e) =>
      e.includes("Compression is not implemented"),
    );
    expect(compressionNoteIdx).toBeGreaterThan(0);
    const prevClearIdx = events.lastIndexOf("clear", compressionNoteIdx);
    const prevIntroIdx = events.lastIndexOf("intro:FreeRouter Setup", compressionNoteIdx);
    expect(prevClearIdx).toBeGreaterThan(-1);
    expect(prevIntroIdx).toBeGreaterThan(prevClearIdx);
    expect(events[compressionNoteIdx + 1]).toBe("select:Select configuration section");
  });

  it("returns to provider menu on Esc or empty Enter when setting an API key", async () => {
    await writeConfig(createDefaultConfig());
    await writeUserProvider({
      id: "alpha",
      name: "Alpha",
      base_url: "https://alpha.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });
    await setStoredKey("alpha", "sk-keep-me");

    const db = openDatabase();
    upsertModels(
      db,
      "alpha",
      [{ id: "m1:free", contextLength: 8192, supportsTools: true }],
      "2026-11-27T00:00:00Z",
    );
    db.close();

    const { prompts, selectOptionSnapshots } = createScriptedPrompts([
      "providers",
      "provider:alpha",
      "key",
      BACK, // Esc while typing key -> returns to provider menu, does not exit setup
      "key",
      "   ", // empty Enter -> returns to provider menu without changing key
      "back",
      "back",
      "exit",
    ]);

    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: false, cancelled: false });
    expect((await readStoredKeys(["alpha"])).get("alpha")?.key).toBe("sk-keep-me");

    const mainMenu = selectOptionSnapshots.find(
      (s) => s.message === "Select configuration section",
    );
    expect(mainMenu?.options.map((o) => o.value)).toEqual([
      "providers",
      "models",
      "routing",
      "compression",
      "exit",
    ]);
    const modelsOpt = mainMenu?.options.find((o) => o.value === "models");
    expect(modelsOpt?.hint).toBe("1 enabled");
  });

  it("configures free/auto exclusions and priority order without an Add model option", async () => {
    await writeConfig(createDefaultConfig());
    await writeUserProvider({
      id: "alpha",
      name: "Alpha",
      base_url: "https://alpha.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });

    const db = openDatabase();
    upsertModels(
      db,
      "alpha",
      [
        { id: "m1:free", contextLength: 8192, supportsTools: true },
        { id: "m2:free", contextLength: 8192, supportsTools: true },
        { id: "m3:free", contextLength: 8192, supportsTools: true },
        { id: "m4:free", contextLength: 8192, supportsTools: true },
      ],
      "2026-11-27T00:00:00Z",
    );
    db.close();

    const { prompts, selectOptionSnapshots } = createScriptedPrompts([
      "routing",
      "auto",
      "disable",
      ["alpha/m3:free"],
      "priority",
      "back", // back from free/auto
      "back", // back from routing
      "exit",
    ]);

    let pickerReceived: string[] = [];
    const result = await runSetupSession({
      isTty: true,
      prompts,
      orderPicker: async ({ models, onChange }) => {
        pickerReceived = [...models];
        const next = ["alpha/m1:free", "alpha/m4:free", "alpha/m2:free"];
        await onChange?.(next);
        return { cancelled: false, list: next };
      },
    });
    expect(result).toEqual({ saved: true, cancelled: false });
    expect(pickerReceived).toEqual(["alpha/m1:free", "alpha/m2:free", "alpha/m4:free"]);

    const routingMenu = selectOptionSnapshots.find((s) => s.message === "Configure routing");
    expect(routingMenu?.options.map((o) => o.value)).toEqual([
      "auto",
      "custom",
      "import_export",
      "back",
    ]);

    const autoMenu = selectOptionSnapshots.find((s) => s.message.startsWith("free/auto"));
    expect(autoMenu?.options.map((o) => o.value)).toEqual([
      "disable",
      "priority",
      "strategy",
      "update",
      "back",
    ]);
    expect(autoMenu?.options.some((o) => o.value === "add")).toBe(false);

    const saved = await loadConfig();
    expect(saved.auto_disabled).toEqual(["alpha/m3:free"]);
    expect(saved.chain).toEqual(["alpha/m1:free", "alpha/m4:free", "alpha/m2:free"]);
  });

  it("hides cached models from unconfigured key_env providers in setup", async () => {
    await writeConfig(createDefaultConfig());
    await writeUserProvider({
      id: "unconfigured",
      name: "Unconfigured",
      base_url: "https://unconfigured.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
      key_env: "UNCONFIGURED_API_KEY",
    });

    const db = openDatabase();
    upsertModels(
      db,
      "unconfigured",
      [{ id: "hidden:free", contextLength: 8192, supportsTools: true }],
      "2026-11-27T00:00:00Z",
    );
    db.close();

    const { prompts, notes, selectOptionSnapshots } = createScriptedPrompts(["models", "exit"]);
    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: false, cancelled: false });

    const mainMenu = selectOptionSnapshots.find(
      (s) => s.message === "Select configuration section",
    );
    expect(mainMenu?.options.find((o) => o.value === "models")?.hint).toBe("0 enabled");
    expect(notes.some((n) => n.includes("Add a provider API key first"))).toBe(true);
  });

  it("exports routing to JSON and imports it merged by route name", async () => {
    await writeConfig({
      ...createDefaultConfig(),
      chain: ["alpha/m1:free"],
      routes: { coding: ["alpha/m2:free"] },
    });
    await writeUserProvider({
      id: "alpha",
      name: "Alpha",
      base_url: "https://alpha.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });

    const exportPath = join(home, "exported-routes.json");
    const exportRun = createScriptedPrompts([
      "routing",
      "import_export",
      "export",
      exportPath,
      "back",
      "back",
      "exit",
    ]);
    await runSetupSession({ isTty: true, prompts: exportRun.prompts });
    expect(JSON.parse(await readFile(exportPath, "utf8"))).toEqual({
      auto: ["alpha/m1:free"],
      auto_disabled: [],
      auto_strategy: "priority",
      routes: { coding: ["alpha/m2:free"] },
      route_strategies: {},
    });

    const importPath = join(home, "imported-routes.json");
    await writeFile(
      importPath,
      JSON.stringify({
        auto: ["alpha/m3:free"],
        auto_disabled: ["alpha/m1:free"],
        auto_strategy: "lkgp",
        routes: { coding: ["alpha/m4:free"], chat: ["alpha/m5:free"] },
        route_strategies: { coding: "context-optimized" },
      }),
      "utf8",
    );

    const importRun = createScriptedPrompts([
      "routing",
      "import_export",
      "import",
      importPath,
      "back",
      "back",
      "exit",
    ]);
    const result = await runSetupSession({ isTty: true, prompts: importRun.prompts });
    expect(result).toEqual({ saved: true, cancelled: false });

    const saved = await loadConfig();
    expect(saved.chain).toEqual(["alpha/m3:free"]);
    expect(saved.auto_disabled).toEqual(["alpha/m1:free"]);
    expect(saved.auto_strategy).toBe("lkgp");
    expect(saved.routes).toEqual({
      coding: ["alpha/m4:free"],
      chat: ["alpha/m5:free"],
    });
    expect(saved.route_strategies).toEqual({ coding: "context-optimized" });
    expect(importRun.notes.some((n) => n.includes("Imported 1 prioritized auto model(s)"))).toBe(
      true,
    );
  });

  it("tests free/auto models on Update and disables the failing ones in auto_disabled", async () => {
    await writeConfig({
      ...createDefaultConfig(),
      chain: ["alpha/m1:free", "alpha/m2:free"],
    });
    await writeUserProvider({
      id: "alpha",
      name: "Alpha",
      base_url: "https://alpha.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });
    await setStoredKey("alpha", "sk-alpha");

    const db = openDatabase();
    upsertModels(
      db,
      "alpha",
      [
        { id: "m1:free", contextLength: 8192, supportsTools: true },
        { id: "m2:free", contextLength: 8192, supportsTools: true },
      ],
      "2026-11-27T00:00:00Z",
    );
    db.close();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      const content = body.model === "m1:free" ? "2" : "3";
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const { prompts, notes, progressEvents } = createScriptedPrompts([
      "routing",
      "auto",
      "update",
      ["alpha/m2:free"],
      "back",
      "back",
      "exit",
    ]);
    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: true, cancelled: false });
    expect(progressEvents).toEqual([
      "start:Testing 2 model(s) (this may take a while)... (0/2)",
      "advance:1:Testing 2 model(s) (1/2) — alpha/m1:free: ok",
      "advance:1:Testing 2 model(s) (2/2) — alpha/m2:free: fail",
      "stop:Tested 2 model(s): 1 passed, 1 failed.",
    ]);
    expect(notes.some((n) => n.includes("PASS  alpha/m1:free"))).toBe(true);
    expect(notes.some((n) => n.includes("FAIL  alpha/m2:free"))).toBe(true);
    expect(notes.some((n) => n.includes("Disabled 1 non-working model(s) in free/auto."))).toBe(
      true,
    );

    const saved = await loadConfig();
    expect(saved.auto_disabled).toEqual(["alpha/m2:free"]);
  });

  it("tests custom route models on Update with live progress and removes failing ones", async () => {
    await writeConfig({
      ...createDefaultConfig(),
      routes: { coding: ["alpha/m1:free", "alpha/m2:free"] },
    });
    await writeUserProvider({
      id: "alpha",
      name: "Alpha",
      base_url: "https://alpha.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });
    await setStoredKey("alpha", "sk-alpha");

    const db = openDatabase();
    upsertModels(
      db,
      "alpha",
      [
        { id: "m1:free", contextLength: 8192, supportsTools: true },
        { id: "m2:free", contextLength: 8192, supportsTools: true },
      ],
      "2026-11-27T00:00:00Z",
    );
    db.close();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      const content = body.model === "m1:free" ? "2" : "oops";
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const { prompts, progressEvents } = createScriptedPrompts([
      "routing",
      "custom",
      "route:coding",
      "update",
      ["alpha/m2:free"],
      "back",
      "back",
      "back",
      "exit",
    ]);
    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: true, cancelled: false });
    expect(progressEvents).toEqual([
      "start:Testing 2 model(s) (this may take a while)... (0/2)",
      "advance:1:Testing 2 model(s) (1/2) — alpha/m1:free: ok",
      "advance:1:Testing 2 model(s) (2/2) — alpha/m2:free: fail",
      "stop:Tested 2 model(s): 1 passed, 1 failed.",
    ]);
    expect((await loadConfig()).routes.coding).toEqual(["alpha/m1:free"]);
  });

  it("configures routing strategies per route for free/auto and custom routes", async () => {
    await writeConfig({
      ...createDefaultConfig(),
      routes: { coding: ["alpha/m1:free", "alpha/m2:free"] },
    });
    await writeUserProvider({
      id: "alpha",
      name: "Alpha",
      base_url: "https://alpha.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });

    const db = openDatabase();
    upsertModels(
      db,
      "alpha",
      [
        { id: "m1:free", contextLength: 8192, supportsTools: true },
        { id: "m2:free", contextLength: 32768, supportsTools: true },
      ],
      "2026-11-27T00:00:00Z",
    );
    db.close();

    const { prompts } = createScriptedPrompts([
      "routing",
      "auto",
      "strategy",
      "round-robin",
      "back",
      "custom",
      "route:coding",
      "strategy",
      "context-optimized",
      "back",
      "back",
      "back",
      "exit",
    ]);

    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: true, cancelled: false });

    const saved = await loadConfig();
    expect(saved.auto_strategy).toBe("round-robin");
    expect(saved.route_strategies).toEqual({ coding: "context-optimized" });
  });

  it("shows provider description, limits, caveats in Configure providers and tests that provider's models", async () => {
    await writeConfig(createDefaultConfig());
    await writeUserProvider({
      id: "alpha",
      name: "Alpha",
      base_url: "https://alpha.example.com/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
      key_env: "ALPHA_API_KEY",
      signup_url: "https://alpha.example.com/signup",
      description: "Alpha free tier with strict rate limits.",
      limits: {
        requests_per_minute: 20,
        requests_per_day: 200,
        note: "1 req burst limit",
      },
      caveats: ["Requires email verification before chat requests work."],
    });
    await setStoredKey("alpha", "sk-alpha");

    const db = openDatabase();
    upsertModels(
      db,
      "alpha",
      [
        { id: "ok:free", contextLength: 8192, supportsTools: true },
        { id: "bad:free", contextLength: 8192, supportsTools: true },
      ],
      "2026-11-27T00:00:00Z",
    );
    db.close();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      const content = body.model === "ok:free" ? "2" : "no";
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const { prompts, notes, selectOptionSnapshots } = createScriptedPrompts([
      "providers",
      "provider:alpha",
      "test_models",
      ["alpha/bad:free"],
      "back",
      "back",
      "exit",
    ]);

    const result = await runSetupSession({ isTty: true, prompts });
    expect(result).toEqual({ saved: true, cancelled: false });

    const providersMenu = selectOptionSnapshots.find((s) => s.message === "Configure providers");
    const alphaOption = providersMenu?.options.find((o) => o.value === "provider:alpha");
    expect(alphaOption?.hint).toContain("20 RPM");
    expect(alphaOption?.hint).toContain("200 RPD");
    expect(alphaOption?.hint).toContain("caveats");

    const detailNote = notes.find((n) => n.includes("Alpha free tier with strict rate limits."));
    expect(detailNote).toContain("20 RPM");
    expect(detailNote).toContain("200 RPD");
    expect(detailNote).toContain("1 req burst limit");
    expect(detailNote).toContain("Requires email verification");
    expect(detailNote).toContain("https://alpha.example.com/signup");
    expect(detailNote).toContain("ALPHA_API_KEY");

    expect((await loadConfig()).disabled_models).toEqual(["alpha/bad:free"]);
  });
});
