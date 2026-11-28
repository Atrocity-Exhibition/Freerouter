import { PassThrough, type Readable, type Writable } from "node:stream";
import { styleText } from "node:util";
import * as clack from "@clack/prompts";
import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { type Config, createDefaultConfig, routeNameSchema } from "../../config/schema";
import { forwardChatCompletion } from "../../gateway/chat";
import { warnLegacyKeyFile } from "../../keys/key-file";
import { readStoredKeys } from "../../keys/store";
import { isFreeModel } from "../../registry/free-rules";
import { loadProviderSources } from "../../registry/load";
import type { FreeRule, Provider } from "../../registry/schema";
import { validateNewProviderId } from "../../registry/user-providers";
import { type CommitSetupOptions, commitSetupState } from "../../setup/commit";
import {
  type ModelPickerFn,
  type ModelPickerTestResult,
  runModelPicker,
} from "../../setup/model-picker";
import {
  createSetupState,
  deleteNamedRoute,
  effectiveKeyStatus,
  effectiveProviders,
  hasUnsavedChanges,
  mergeEffectiveModels,
  reconcileCommittedState,
  type SetupState,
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
} from "../../setup/state";
import { openDatabase } from "../../store/db";
import { listModels, type ModelRow } from "../../store/models";
import { fetchProviderModels } from "../../sync/fetch-models";
import type { NormalizedModel } from "../../sync/normalize";
import { extractChatReply, truncateText } from "../../util/chat-reply";
import { BadArgumentsError, ConfigNotFoundError, errorMessage } from "../../util/errors";

export interface SelectOption<T> {
  value: T;
  label: string;
  hint?: string;
}

export interface SetupPrompts {
  clearScreen?: () => void;
  intro(title: string): void;
  outro(message: string): void;
  note(message: string, title?: string): void;
  warn(message: string): void;
  error(message: string): void;
  select<T>(options: {
    message: string;
    options: SelectOption<T>[];
    backValue?: T;
  }): Promise<T | symbol>;
  multiselect<T>(options: {
    message: string;
    options: SelectOption<T>[];
    initialValues?: T[];
    required?: boolean;
  }): Promise<T[] | symbol>;
  text(options: {
    message: string;
    placeholder?: string;
    defaultValue?: string;
    validate?: (value: string) => string | undefined;
  }): Promise<string | symbol>;
  password(options: {
    message: string;
    validate?: (value: string) => string | undefined;
  }): Promise<string | symbol>;
  confirm(options: { message: string; initialValue?: boolean }): Promise<boolean | symbol>;
  isCancel(value: unknown): boolean;
}

export type FetchModelsFn = (options: {
  provider: Provider;
  apiKey?: string;
}) => Promise<NormalizedModel[]>;

export interface RunSetupOptions {
  isTty?: boolean;
  prompts?: SetupPrompts;
  commitOptions?: CommitSetupOptions;
  fetchModelsFn?: FetchModelsFn;
  modelPicker?: ModelPickerFn;
}

export interface RunSetupResult {
  saved: boolean;
  cancelled: boolean;
}

const CANCEL_SENTINEL = Symbol("setup-cancel");

export interface ArrowSelectDeps {
  input?: Readable & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => unknown;
  };
  output?: Writable;
}

export async function selectWithArrows<T>(
  options: {
    message: string;
    options: SelectOption<T>[];
    backValue?: T;
  },
  deps: ArrowSelectDeps = {},
): Promise<T | symbol> {
  const source = deps.input ?? process.stdin;
  const output = deps.output ?? process.stdout;
  const proxy = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => unknown;
  };
  proxy.isTTY = source.isTTY;
  proxy.setRawMode = (mode: boolean) => source.setRawMode?.(mode);

  const controller = new AbortController();
  let wentBack = false;

  const onData = (chunk: Buffer | string) => {
    const raw = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    if (raw.includes("\x1b[D") || raw.includes("\x1bOD")) {
      if (options.backValue !== undefined) {
        wentBack = true;
        controller.abort();
        return;
      }
      const stripped = raw.replaceAll("\x1b[D", "").replaceAll("\x1bOD", "");
      if (stripped.length === 0) return;
      proxy.write(stripped.replaceAll("\x1b[C", "\r").replaceAll("\x1bOC", "\r"));
      return;
    }
    if (raw.includes("\x1b[C") || raw.includes("\x1bOC")) {
      proxy.write(raw.replaceAll("\x1b[C", "\r").replaceAll("\x1bOC", "\r"));
      return;
    }
    proxy.write(chunk);
  };

  source.on("data", onData);
  source.resume();
  try {
    const result = await clack.select({
      message:
        options.backValue !== undefined
          ? `${options.message}  ← back • →/enter select`
          : options.message,
      options: options.options as never,
      input: proxy,
      output,
      signal: controller.signal,
    });
    if (wentBack && options.backValue !== undefined) {
      return options.backValue;
    }
    return result as T | symbol;
  } finally {
    source.off("data", onData);
    source.pause?.();
    proxy.end();
  }
}

function createClackPrompts(): SetupPrompts {
  return {
    clearScreen: process.stdout.isTTY
      ? () => {
          process.stdout.write("\x1b[2J\x1b[H");
        }
      : undefined,
    intro: (title) => clack.intro(title),
    outro: (message) => clack.outro(message),
    note: (message, title) => clack.note(message, title),
    warn: (message) => clack.log.warn(message),
    error: (message) => clack.log.error(message),
    select: (options) => selectWithArrows(options),
    multiselect: (options) =>
      clack.multiselect({
        message: options.message,
        options: options.options as never,
        initialValues: options.initialValues as never,
        required: options.required,
      }) as Promise<never>,
    text: (options) =>
      clack.text({
        ...options,
        validate: options.validate
          ? (value: string | undefined) => options.validate?.(value ?? "")
          : undefined,
      }),
    password: (options) =>
      clack.password({
        ...options,
        mask: "*",
        validate: options.validate
          ? (value: string | undefined) => options.validate?.(value ?? "")
          : undefined,
      }),
    confirm: (options) => clack.confirm(options),
    isCancel: (value) => clack.isCancel(value),
  };
}

function isKeyConfigured(state: SetupState, providerId: string): boolean {
  const status = effectiveKeyStatus(state, providerId).status;
  return status === "staged" || status === "env" || status === "keychain" || status === "file";
}

function formatProviderLabel(state: SetupState, provider: Provider): string {
  const tags: string[] = [];
  if (isKeyConfigured(state, provider.id)) {
    tags.push(styleText("green", "[configured]"));
  }
  if (state.config.disabled_providers.includes(provider.id)) {
    tags.push("[disabled]");
  }
  const suffix = tags.length > 0 ? ` ${tags.join(", ")}` : "";
  return `${provider.id} (${provider.name})${suffix}`;
}

interface SetupNotice {
  kind: "note" | "warn" | "error";
  message: string;
  title?: string;
}

interface SetupScreen {
  notices: SetupNotice[];
}

function pushNotice(screen: SetupScreen, notice: SetupNotice): void {
  screen.notices.push(notice);
}

function flushNotices(prompts: SetupPrompts, screen: SetupScreen): void {
  for (const notice of screen.notices.splice(0, screen.notices.length)) {
    if (notice.kind === "note") {
      prompts.note(notice.message, notice.title);
    } else if (notice.kind === "warn") {
      prompts.warn(notice.message);
    } else {
      prompts.error(notice.message);
    }
  }
}

function renderMenuScreen(prompts: SetupPrompts, screen: SetupScreen): void {
  if (prompts.clearScreen) {
    prompts.clearScreen();
    prompts.intro("FreeRouter Setup");
  }
  flushNotices(prompts, screen);
}

async function autoSyncProvider(
  state: SetupState,
  provider: Provider,
  apiKey: string,
  screen: SetupScreen,
  fetchModelsFn: FetchModelsFn,
): Promise<void> {
  try {
    const allModels = await fetchModelsFn({ provider, apiKey });
    const freeModels = allModels.filter((model) => isFreeModel(model, provider.free_rule));
    stageProviderModels(state, provider.id, freeModels);
    const preview = freeModels
      .slice(0, 6)
      .map((model) => model.id)
      .join(", ");
    const more = freeModels.length > 6 ? `, +${freeModels.length - 6} more` : "";
    const listed = freeModels.length > 0 ? `: ${preview}${more}` : "";
    pushNotice(screen, {
      kind: "note",
      message: `Synced ${freeModels.length} free / ${allModels.length} models for ${provider.id}${listed}.`,
      title: provider.id,
    });
  } catch (error) {
    pushNotice(screen, {
      kind: "warn",
      message: `Auto-sync for ${provider.id} failed: ${errorMessage(error)}`,
    });
  }
}

function setupProviderKey(state: SetupState, provider: Provider): string | undefined {
  if (provider.key_env && process.env[provider.key_env]) {
    return process.env[provider.key_env];
  }
  const staged = state.stagedKeys.get(provider.id);
  if (staged?.action === "set") return staged.key;
  if (staged?.action === "delete") return undefined;
  return state.storedKeys.get(provider.id)?.key;
}

function formatKeyHint(state: SetupState, provider: Provider): string {
  const status = effectiveKeyStatus(state, provider.id);
  const parts: string[] = [];
  if (status.status === "staged") {
    parts.push(`key: staged ${status.masked ?? ""}`.trim());
  } else if (status.status === "deleted") {
    parts.push("key: staged deletion");
  } else if (status.status === "env") {
    parts.push("key: env");
  } else if (status.status === "keychain" || status.status === "file") {
    parts.push(`key: ${status.status} ${status.masked ?? ""}`.trim());
  } else {
    parts.push("key: missing");
  }

  if (status.envOverridesStored) {
    parts.push("env overrides stored key");
  }
  return parts.join(", ");
}

function canonicalModels(models: ModelRow[]): string[] {
  return models.map((model) => `${model.provider}/${model.model_id}`);
}

function activeEnabledModels(state: SetupState, models: ModelRow[]): string[] {
  const disabledProviders = new Set(state.config.disabled_providers);
  const disabledModels = new Set(state.config.disabled_models);
  return canonicalModels(models).filter((canonical) => {
    const slash = canonical.indexOf("/");
    const providerId = canonical.slice(0, slash);
    return !disabledProviders.has(providerId) && !disabledModels.has(canonical);
  });
}

async function promptSelectOrCancel<T>(
  prompts: SetupPrompts,
  options: Parameters<SetupPrompts["select"]>[0],
): Promise<T | typeof CANCEL_SENTINEL> {
  const value = await prompts.select(options);
  if (prompts.isCancel(value)) {
    return CANCEL_SENTINEL;
  }
  return value as T;
}

async function promptTextOrCancel(
  prompts: SetupPrompts,
  options: Parameters<SetupPrompts["text"]>[0],
): Promise<string | typeof CANCEL_SENTINEL> {
  const value = await prompts.text(options);
  if (prompts.isCancel(value)) {
    return CANCEL_SENTINEL;
  }
  return String(value);
}

async function promptPasswordOrCancel(
  prompts: SetupPrompts,
  options: Parameters<SetupPrompts["password"]>[0],
): Promise<string | typeof CANCEL_SENTINEL> {
  const value = await prompts.password(options);
  if (prompts.isCancel(value)) {
    return CANCEL_SENTINEL;
  }
  return String(value);
}

type PersistSetupFn = () => Promise<boolean>;

async function addCustomProviderFlow(
  state: SetupState,
  prompts: SetupPrompts,
  screen: SetupScreen,
  fetchModelsFn: FetchModelsFn,
  persistSetup: PersistSetupFn,
): Promise<boolean> {
  renderMenuScreen(prompts, screen);
  const existingIds = new Set(effectiveProviders(state).map((provider) => provider.id));
  const id = await promptTextOrCancel(prompts, {
    message: "Provider ID (lowercase letters, digits, hyphens)",
    placeholder: "myprovider",
    validate: (value) => {
      const trimmed = value.trim();
      const idError = validateNewProviderId(trimmed);
      if (idError) {
        return idError;
      }
      if (existingIds.has(trimmed)) {
        return `Provider "${trimmed}" already exists.`;
      }
      return undefined;
    },
  });
  if (id === CANCEL_SENTINEL) return false;
  const providerId = id.trim();

  const name = await promptTextOrCancel(prompts, {
    message: "Display name",
    placeholder: "My Provider",
    validate: (value) => (value.trim().length === 0 ? "Display name is required." : undefined),
  });
  if (name === CANCEL_SENTINEL) return false;

  const baseUrl = await promptTextOrCancel(prompts, {
    message: "Base URL (OpenAI-compatible)",
    placeholder: "https://api.example.com/v1",
    validate: (value) => {
      try {
        const parsed = new URL(value.trim());
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return "Enter a valid http(s) URL.";
        }
        return undefined;
      } catch {
        return "Enter a valid http(s) URL.";
      }
    },
  });
  if (baseUrl === CANCEL_SENTINEL) return false;

  const ruleType = await prompts.select<FreeRule["type"]>({
    message: "Free model rule",
    options: [
      { value: "suffix", label: "suffix", hint: "e.g. :free" },
      { value: "prefix", label: "prefix", hint: "e.g. free/" },
      { value: "allowlist", label: "allowlist", hint: "explicit model IDs" },
      { value: "price_zero", label: "price_zero", hint: "prompt and completion price == 0" },
    ],
  });
  if (prompts.isCancel(ruleType)) return false;

  let freeRule: FreeRule;
  if (ruleType === "suffix") {
    const suffix = await promptTextOrCancel(prompts, {
      message: "Model ID suffix",
      defaultValue: ":free",
      placeholder: ":free",
      validate: (value) => (value.trim().length === 0 ? "Suffix is required." : undefined),
    });
    if (suffix === CANCEL_SENTINEL) return false;
    freeRule = { type: "suffix", value: suffix.trim() };
  } else if (ruleType === "prefix") {
    const prefix = await promptTextOrCancel(prompts, {
      message: "Model ID prefix",
      defaultValue: "free/",
      placeholder: "free/",
      validate: (value) => (value.trim().length === 0 ? "Prefix is required." : undefined),
    });
    if (prefix === CANCEL_SENTINEL) return false;
    freeRule = { type: "prefix", value: prefix.trim() };
  } else if (ruleType === "allowlist") {
    const allowlistRaw = await promptTextOrCancel(prompts, {
      message: "Allowed model IDs (comma-separated)",
      placeholder: "model-a, model-b",
      validate: (value) => {
        const entries = value
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        return entries.length === 0 ? "Enter at least one model ID." : undefined;
      },
    });
    if (allowlistRaw === CANCEL_SENTINEL) return false;
    freeRule = {
      type: "allowlist",
      value: allowlistRaw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    };
  } else {
    freeRule = { type: "price_zero" };
  }

  const keyEnv = await promptTextOrCancel(prompts, {
    message: "Environment variable name for API key (optional)",
    placeholder: "MYPROVIDER_API_KEY",
    validate: (value) => {
      const trimmed = value.trim();
      if (trimmed.length > 0 && !/^[A-Z_][A-Z0-9_]*$/.test(trimmed)) {
        return "Use uppercase letters, digits, and underscores (e.g. MY_API_KEY).";
      }
      return undefined;
    },
  });
  if (keyEnv === CANCEL_SENTINEL) return false;

  const secret = await promptPasswordOrCancel(prompts, {
    message: "API key (optional, leave empty to skip)",
  });
  if (secret === CANCEL_SENTINEL) return false;

  const provider: Provider = {
    id: providerId,
    name: name.trim(),
    base_url: baseUrl.trim(),
    api_style: "openai",
    auth: { type: "bearer" },
    models_endpoint: "/models",
    free_rule: freeRule,
    ...(keyEnv.trim().length > 0 ? { key_env: keyEnv.trim() } : {}),
  };

  const trimmedSecret = secret.trim();
  stageProviderAdd(state, provider, trimmedSecret.length > 0 ? trimmedSecret : undefined);
  if (trimmedSecret.length > 0) {
    await autoSyncProvider(state, provider, trimmedSecret, screen, fetchModelsFn);
  }
  await persistSetup();
  return true;
}

async function manageSingleProviderFlow(
  state: SetupState,
  provider: Provider,
  prompts: SetupPrompts,
  screen: SetupScreen,
  fetchModelsFn: FetchModelsFn,
  persistSetup: PersistSetupFn,
): Promise<boolean> {
  while (true) {
    const disabled = state.config.disabled_providers.includes(provider.id);
    const keyInfo = effectiveKeyStatus(state, provider.id);
    if (keyInfo.envOverridesStored && provider.key_env) {
      pushNotice(screen, {
        kind: "note",
        message: `Environment variable ${provider.key_env} is active and overrides stored keys.`,
        title: provider.id,
      });
    }
    renderMenuScreen(prompts, screen);

    const action = await prompts.select<"key" | "toggle" | "sync" | "remove" | "back">({
      message: `Manage provider: ${provider.id} (${provider.name})`,
      backValue: "back",
      options: [
        {
          value: "key",
          label: "Set / replace API key",
          hint: formatKeyHint(state, provider),
        },
        {
          value: "toggle",
          label: disabled ? "Enable locally" : "Disable locally",
          hint: disabled ? "currently disabled" : "currently enabled",
        },
        {
          value: "sync",
          label: "Sync models now",
          hint: "re-fetch free models with the current key",
        },
        {
          value: "remove",
          label: "Remove provider",
          hint: "disable locally or delete stored key/override",
        },
        { value: "back", label: "Back" },
      ],
    });
    if (prompts.isCancel(action)) return false;
    if (action === "back") return true;

    if (action === "toggle") {
      toggleProviderDisabled(state, provider.id);
      await persistSetup();
      continue;
    }

    if (action === "sync") {
      const apiKey = setupProviderKey(state, provider);
      if (!apiKey) {
        pushNotice(screen, {
          kind: "warn",
          message: `No key available for ${provider.id}. Set a key first, then sync.`,
          title: provider.id,
        });
        continue;
      }
      await autoSyncProvider(state, provider, apiKey, screen, fetchModelsFn);
      await persistSetup();
      continue;
    }

    if (action === "key") {
      if (provider.key_env && process.env[provider.key_env]) {
        prompts.warn(
          `${provider.key_env} is currently set in the environment and will override stored keys.`,
        );
      }
      const secret = await promptPasswordOrCancel(prompts, {
        message: `API key for ${provider.id}`,
        validate: (value) => (value.trim().length === 0 ? "API key cannot be empty." : undefined),
      });
      if (secret === CANCEL_SENTINEL) return false;
      const trimmedSecret = secret.trim();
      stageProviderKey(state, provider.id, trimmedSecret);
      await autoSyncProvider(state, provider, trimmedSecret, screen, fetchModelsFn);
      await persistSetup();
      continue;
    }

    if (action === "remove") {
      renderMenuScreen(prompts, screen);
      const removalChoice = await prompts.select<"disable" | "delete" | "back">({
        message: `Remove ${provider.id}`,
        backValue: "back",
        options: [
          {
            value: "disable",
            label: "Disable locally",
            hint: "reversible; preserves stored key and local override",
          },
          {
            value: "delete",
            label: "Delete stored key and local override",
            hint: "deletes stored key and local override immediately",
          },
          { value: "back", label: "Back" },
        ],
      });
      if (prompts.isCancel(removalChoice)) return false;
      if (removalChoice === "back") continue;

      if (removalChoice === "disable") {
        toggleProviderDisabled(state, provider.id, true);
        await persistSetup();
        continue;
      }

      const confirmed = await prompts.confirm({
        message: `Delete stored key and local override for "${provider.id}"?`,
        initialValue: false,
      });
      if (prompts.isCancel(confirmed)) return false;
      if (!confirmed) continue;

      stageProviderDelete(state, provider.id);
      if (provider.key_env && process.env[provider.key_env]) {
        pushNotice(screen, {
          kind: "warn",
          message: `${provider.key_env} is still set in your shell environment and cannot be unset by FreeRouter.`,
        });
      }
      await persistSetup();
      return true;
    }
  }
}

async function configureProvidersFlow(
  state: SetupState,
  prompts: SetupPrompts,
  screen: SetupScreen,
  fetchModelsFn: FetchModelsFn,
  persistSetup: PersistSetupFn,
): Promise<boolean> {
  while (true) {
    renderMenuScreen(prompts, screen);
    const providers = effectiveProviders(state);
    const options: SelectOption<string>[] = [
      {
        value: "add",
        label: "Add custom provider",
        hint: "create a user YAML file under ~/.freerouter/providers/",
      },
      ...providers.map((provider) => ({
        value: `provider:${provider.id}`,
        label: formatProviderLabel(state, provider),
      })),
      { value: "back", label: "Back" },
    ];

    const choice = await promptSelectOrCancel<string>(prompts, {
      message: "Configure providers",
      options,
      backValue: "back",
    });
    if (choice === CANCEL_SENTINEL) return false;
    if (choice === "back") return true;

    if (choice === "add") {
      const ok = await addCustomProviderFlow(state, prompts, screen, fetchModelsFn, persistSetup);
      if (!ok) return false;
      continue;
    }

    if (choice.startsWith("provider:")) {
      const providerId = choice.slice("provider:".length);
      const selected = effectiveProviders(state).find((provider) => provider.id === providerId);
      if (!selected) continue;
      const ok = await manageSingleProviderFlow(
        state,
        selected,
        prompts,
        screen,
        fetchModelsFn,
        persistSetup,
      );
      if (!ok) return false;
    }
  }
}

export const MODEL_TEST_PROMPT = "What's 1+1? Reply with only the number.";

export async function testSetupModels(
  models: string[],
  state: SetupState,
): Promise<ModelPickerTestResult[]> {
  const providers = new Map(effectiveProviders(state).map((provider) => [provider.id, provider]));
  const results: ModelPickerTestResult[] = [];

  for (const canonical of models) {
    const slash = canonical.indexOf("/");
    const providerId = slash > 0 ? canonical.slice(0, slash) : canonical;
    const modelId = slash > 0 ? canonical.slice(slash + 1) : "";
    const provider = providers.get(providerId);
    if (!provider) {
      results.push({ model: canonical, ok: false, message: "provider not found" });
      continue;
    }

    const apiKey = setupProviderKey(state, provider);
    if (!apiKey) {
      results.push({
        model: canonical,
        ok: false,
        message: provider.key_env ? `missing key (${provider.key_env})` : "missing key",
      });
      continue;
    }

    const started = Date.now();
    try {
      const { response } = await forwardChatCompletion({
        provider,
        modelId,
        body: {
          model: canonical,
          messages: [{ role: "user", content: MODEL_TEST_PROMPT }],
          stream: false,
        },
        apiKey,
        timeoutMs: state.config.request_timeout_ms,
      });
      const latencyMs = Date.now() - started;
      const text = await response.text();
      if (!response.ok) {
        results.push({
          model: canonical,
          ok: false,
          message: `HTTP ${response.status}: ${truncateText(text, 120)}`,
          latencyMs,
        });
        continue;
      }

      const reply = extractChatReply(text).trim();
      const ok = /\b2\b/.test(reply);
      results.push({
        model: canonical,
        ok,
        message: ok
          ? `ok (${latencyMs}ms): ${truncateText(reply, 80)}`
          : `expected 2, got: ${truncateText(reply, 80)}`,
        latencyMs,
      });
    } catch (error) {
      results.push({
        model: canonical,
        ok: false,
        message: errorMessage(error),
        latencyMs: Date.now() - started,
      });
    }
  }

  return results;
}

async function configureModelsFlow(
  state: SetupState,
  models: ModelRow[],
  screen: SetupScreen,
  modelPicker: ModelPickerFn,
  persistSetup: PersistSetupFn,
): Promise<boolean> {
  const pickerModels = canonicalModels(models);
  if (pickerModels.length === 0) {
    pushNotice(screen, {
      kind: "note",
      message: "No cached models found. Run `freerouter sync` first.",
      title: "Models",
    });
    return true;
  }

  const applySnapshot = async (snapshot: { disabled: string[]; defaultModel?: string }) => {
    const nextDisabled = new Set(snapshot.disabled);
    for (const canonical of pickerModels) {
      toggleModelDisabled(state, canonical, nextDisabled.has(canonical));
    }
    if (snapshot.defaultModel !== state.config.default_model) {
      setDefaultModel(state, snapshot.defaultModel);
    }
    if (hasUnsavedChanges(state)) {
      await persistSetup();
    }
  };

  const result = await modelPicker({
    models: pickerModels,
    disabled: state.config.disabled_models,
    defaultModel: state.config.default_model,
    onTest: (targets) => testSetupModels(targets, state),
    onChange: applySnapshot,
  });
  if (result.cancelled) {
    return false;
  }

  await applySnapshot(result);
  return true;
}

async function editCandidateListFlow(
  title: string,
  initialList: string[],
  state: SetupState,
  models: ModelRow[],
  prompts: SetupPrompts,
  screen: SetupScreen,
  allowDeleteRoute: boolean,
  onChange?: (list: string[]) => Promise<void>,
): Promise<{ action: "save"; list: string[] } | { action: "delete" } | { action: "cancel" }> {
  const list = [...initialList];

  while (true) {
    renderMenuScreen(prompts, screen);
    const enabled = activeEnabledModels(state, models);
    const activeSet = new Set(canonicalModels(models));
    const options: SelectOption<string>[] = [
      {
        value: "add",
        label: "Add model",
        hint: enabled.length > 0 ? "from active enabled models" : "no active models cached",
      },
      ...(list.length > 1
        ? [{ value: "move_up", label: "Move entry up", hint: "reorder priority" }]
        : []),
      ...(list.length > 0 ? [{ value: "remove", label: "Remove entry" }] : []),
      ...(list.length > 0 ? [{ value: "clear", label: "Clear all entries" }] : []),
      ...(allowDeleteRoute ? [{ value: "delete_route", label: "Delete this route" }] : []),
      { value: "back", label: "Done" },
    ];

    if (list.length > 0) {
      const formatted = list
        .map((entry, idx) => {
          const stale = !activeSet.has(entry) ? " (not in active cache)" : "";
          return `${idx + 1}. ${entry}${stale}`;
        })
        .join("\n");
      prompts.note(formatted, title);
    }

    const action = await prompts.select<string>({
      message: title,
      options,
      backValue: "back",
    });
    if (prompts.isCancel(action)) return { action: "cancel" };
    if (action === "back") return { action: "save", list };
    if (action === "delete_route") return { action: "delete" };
    if (action === "clear") {
      list.splice(0, list.length);
      await onChange?.([...list]);
      continue;
    }

    if (action === "add") {
      const remaining = enabled.filter((item) => !list.includes(item));
      if (remaining.length === 0) {
        pushNotice(screen, {
          kind: "note",
          message: "No additional active enabled models available to add.",
          title,
        });
        continue;
      }
      renderMenuScreen(prompts, screen);
      const chosen = await promptSelectOrCancel<string>(prompts, {
        message: "Select model to append",
        backValue: "__back__",
        options: [
          ...remaining.map((canonical) => ({ value: canonical, label: canonical })),
          { value: "__back__", label: "Back" },
        ],
      });
      if (chosen === CANCEL_SENTINEL) return { action: "cancel" };
      if (chosen !== "__back__") {
        list.push(chosen);
        await onChange?.([...list]);
      }
      continue;
    }

    if (action === "move_up") {
      renderMenuScreen(prompts, screen);
      const chosen = await prompts.select<string>({
        message: "Select entry to move up",
        backValue: "__back__",
        options: [
          ...list.slice(1).map((entry, idx) => ({
            value: String(idx + 1),
            label: `${idx + 2}. ${entry}`,
          })),
          { value: "__back__", label: "Back" },
        ],
      });
      if (prompts.isCancel(chosen)) return { action: "cancel" };
      if (chosen !== "__back__") {
        const idx = Number(chosen);
        const prev = list[idx - 1];
        const cur = list[idx];
        if (prev !== undefined && cur !== undefined) {
          list[idx - 1] = cur;
          list[idx] = prev;
          await onChange?.([...list]);
        }
      }
      continue;
    }

    if (action === "remove") {
      renderMenuScreen(prompts, screen);
      const chosen = await prompts.select<string>({
        message: "Select entry to remove",
        backValue: "__back__",
        options: [
          ...list.map((entry, idx) => ({
            value: String(idx),
            label: `${idx + 1}. ${entry}`,
          })),
          { value: "__back__", label: "Back" },
        ],
      });
      if (prompts.isCancel(chosen)) return { action: "cancel" };
      if (chosen !== "__back__") {
        list.splice(Number(chosen), 1);
        await onChange?.([...list]);
      }
    }
  }
}

function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  const mod10 = n % 10;
  if (mod10 === 1) return `${n}st`;
  if (mod10 === 2) return `${n}nd`;
  if (mod10 === 3) return `${n}rd`;
  return `${n}th`;
}

async function pickFallbackModel(
  message: string,
  candidates: string[],
  prompts: SetupPrompts,
  screen: SetupScreen,
  options: { current?: string; allowClear?: boolean; clearLabel?: string } = {},
): Promise<
  | { action: "pick"; value: string }
  | { action: "clear" }
  | { action: "back" }
  | { action: "cancel" }
> {
  if (candidates.length === 0 && !options.current) {
    pushNotice(screen, {
      kind: "note",
      message: "No active enabled models available.",
      title: "Fallback order",
    });
    return { action: "back" };
  }

  renderMenuScreen(prompts, screen);
  const selectOptions: SelectOption<string>[] = [
    ...candidates.map((canonical) => ({
      value: canonical,
      label: canonical,
      hint: options.current === canonical ? "current" : undefined,
    })),
    ...(options.allowClear && options.current
      ? [{ value: "__clear__", label: options.clearLabel ?? "Clear this slot" }]
      : []),
    { value: "__back__", label: "Back" },
  ];

  const chosen = await promptSelectOrCancel<string>(prompts, {
    message,
    options: selectOptions,
    backValue: "__back__",
  });
  if (chosen === CANCEL_SENTINEL) return { action: "cancel" };
  if (chosen === "__back__") return { action: "back" };
  if (chosen === "__clear__") return { action: "clear" };
  return { action: "pick", value: chosen };
}

async function editFallbackOrderFlow(
  state: SetupState,
  models: ModelRow[],
  prompts: SetupPrompts,
  screen: SetupScreen,
  persistSetup: PersistSetupFn,
): Promise<boolean> {
  while (true) {
    const defaultModel = state.config.default_model;
    const chain = state.config.chain;
    renderMenuScreen(prompts, screen);
    const enabled = activeEnabledModels(state, models);
    const activeSet = new Set(canonicalModels(models));
    const slotCount = Math.max(2, chain.length);

    const summaryLines = [
      `1. Default: ${defaultModel ?? "(unset)"}${defaultModel && !activeSet.has(defaultModel) ? " (not in active cache)" : ""}`,
      ...Array.from({ length: slotCount }, (_, idx) => {
        const entry = chain[idx];
        const stale = entry && !activeSet.has(entry) ? " (not in active cache)" : "";
        return `${idx + 2}. ${ordinal(idx + 2)} option: ${entry ?? "(unset)"}${stale}`;
      }),
    ];
    prompts.note(summaryLines.join("\n"), "Fallback order (also used by free/auto)");

    const options: SelectOption<string>[] = [
      {
        value: "default",
        label: `Default: ${defaultModel ?? "(unset)"}`,
        hint: "1st model tried (free/default)",
      },
      ...Array.from({ length: slotCount }, (_, idx) => {
        const entry = chain[idx];
        return {
          value: `slot:${idx}`,
          label: `${ordinal(idx + 2)} option: ${entry ?? "(unset)"}`,
          hint: `fallback #${idx + 1}`,
        };
      }),
      {
        value: "add",
        label: "Add more",
        hint:
          enabled.length > 0
            ? `append ${ordinal(chain.length + 2)} option`
            : "no active models cached",
      },
      ...(chain.length > 1
        ? [{ value: "move_up", label: "Move option up", hint: "reorder fallback priority" }]
        : []),
      ...(chain.length > 0 ? [{ value: "remove", label: "Remove option" }] : []),
      ...(chain.length > 0 ? [{ value: "clear", label: "Clear fallback options" }] : []),
      { value: "back", label: "Done" },
    ];

    const action = await promptSelectOrCancel<string>(prompts, {
      message: "Fallback order",
      options,
      backValue: "back",
    });
    if (action === CANCEL_SENTINEL) return false;
    if (action === "back") return true;

    if (action === "clear") {
      setAutoChain(state, []);
      await persistSetup();
      continue;
    }

    if (action === "default") {
      const picked = await pickFallbackModel(
        "Select default model (free/default)",
        enabled,
        prompts,
        screen,
        {
          current: defaultModel,
          allowClear: true,
          clearLabel: "Clear default model",
        },
      );
      if (picked.action === "cancel") return false;
      if (picked.action === "clear") {
        setDefaultModel(state, undefined);
        await persistSetup();
      } else if (picked.action === "pick") {
        setDefaultModel(state, picked.value);
        await persistSetup();
      }
      continue;
    }

    if (action === "add") {
      const remaining = enabled.filter((item) => !chain.includes(item));
      if (remaining.length === 0) {
        pushNotice(screen, {
          kind: "note",
          message: "No additional active enabled models available to add.",
          title: "Fallback order",
        });
        continue;
      }
      const picked = await pickFallbackModel(
        `Select ${ordinal(chain.length + 2)} fallback option`,
        remaining,
        prompts,
        screen,
      );
      if (picked.action === "cancel") return false;
      if (picked.action === "pick") {
        setAutoChain(state, [...chain, picked.value]);
        await persistSetup();
      }
      continue;
    }

    if (action.startsWith("slot:")) {
      const idx = Number(action.slice("slot:".length));
      const existing = chain[idx];
      const candidates = enabled.filter((item) => item === existing || !chain.includes(item));
      const picked = await pickFallbackModel(
        `Select ${ordinal(idx + 2)} fallback option`,
        candidates,
        prompts,
        screen,
        {
          current: existing,
          allowClear: existing !== undefined,
          clearLabel: "Remove this option",
        },
      );
      if (picked.action === "cancel") return false;
      if (picked.action === "clear" && existing !== undefined) {
        const next = [...chain];
        next.splice(idx, 1);
        setAutoChain(state, next);
        await persistSetup();
      } else if (picked.action === "pick") {
        const next = [...chain];
        if (idx < next.length) {
          next[idx] = picked.value;
        } else {
          next.push(picked.value);
        }
        setAutoChain(state, next);
        await persistSetup();
      }
      continue;
    }

    if (action === "move_up") {
      renderMenuScreen(prompts, screen);
      const chosen = await promptSelectOrCancel<string>(prompts, {
        message: "Select fallback option to move up",
        backValue: "__back__",
        options: [
          ...chain.slice(1).map((entry, idx) => ({
            value: String(idx + 1),
            label: `${ordinal(idx + 3)} option: ${entry}`,
          })),
          { value: "__back__", label: "Back" },
        ],
      });
      if (chosen === CANCEL_SENTINEL) return false;
      if (chosen !== "__back__") {
        const idx = Number(chosen);
        const next = [...chain];
        const prev = next[idx - 1];
        const cur = next[idx];
        if (prev !== undefined && cur !== undefined) {
          next[idx - 1] = cur;
          next[idx] = prev;
          setAutoChain(state, next);
          await persistSetup();
        }
      }
      continue;
    }

    if (action === "remove") {
      renderMenuScreen(prompts, screen);
      const chosen = await promptSelectOrCancel<string>(prompts, {
        message: "Select fallback option to remove",
        backValue: "__back__",
        options: [
          ...chain.map((entry, idx) => ({
            value: String(idx),
            label: `${ordinal(idx + 2)} option: ${entry}`,
          })),
          { value: "__back__", label: "Back" },
        ],
      });
      if (chosen === CANCEL_SENTINEL) return false;
      if (chosen !== "__back__") {
        const next = [...chain];
        next.splice(Number(chosen), 1);
        setAutoChain(state, next);
        await persistSetup();
      }
    }
  }
}

async function configureFallbackFlow(
  state: SetupState,
  models: ModelRow[],
  prompts: SetupPrompts,
  screen: SetupScreen,
  persistSetup: PersistSetupFn,
): Promise<boolean> {
  while (true) {
    renderMenuScreen(prompts, screen);
    const orderSummary = [
      `default: ${state.config.default_model ?? "unset"}`,
      ...state.config.chain.map((entry, idx) => `${ordinal(idx + 2)}: ${entry}`),
    ].join(" -> ");

    const action = await prompts.select<"toggle" | "order" | "back">({
      message: "Configure fallback",
      backValue: "back",
      options: [
        {
          value: "toggle",
          label: state.config.fallback ? "Disable fallback" : "Enable fallback",
          hint: state.config.fallback
            ? "currently enabled (explicit models fall back to chain)"
            : "currently disabled (explicit models do not fall back)",
        },
        {
          value: "order",
          label: "Fallback order (default / 2nd / 3rd / add more)",
          hint: orderSummary,
        },
        { value: "back", label: "Back" },
      ],
    });
    if (prompts.isCancel(action)) return false;
    if (action === "back") return true;

    if (action === "toggle") {
      toggleFallback(state);
      await persistSetup();
      continue;
    }

    if (action === "order") {
      const ok = await editFallbackOrderFlow(state, models, prompts, screen, persistSetup);
      if (!ok) return false;
    }
  }
}

async function configureRoutingFlow(
  state: SetupState,
  models: ModelRow[],
  prompts: SetupPrompts,
  screen: SetupScreen,
  persistSetup: PersistSetupFn,
): Promise<boolean> {
  while (true) {
    renderMenuScreen(prompts, screen);
    const routeNames = Object.keys(state.config.routes).sort((a, b) => a.localeCompare(b));
    const options: SelectOption<string>[] = [
      {
        value: "create_route",
        label: "Create custom route (freerouter/<name>)",
        hint: "e.g. freerouter/gpt6, freerouter/coding",
      },
      ...routeNames.map((name) => ({
        value: `route:${name}`,
        label: `freerouter/${name}`,
        hint: state.config.routes[name]?.join(" -> ") || "empty",
      })),
      { value: "back", label: "Back" },
    ];

    const choice = await promptSelectOrCancel<string>(prompts, {
      message: "Configure custom routes (freerouter/<name>)",
      options,
      backValue: "back",
    });
    if (choice === CANCEL_SENTINEL) return false;
    if (choice === "back") return true;

    if (choice === "create_route") {
      renderMenuScreen(prompts, screen);
      const nameRaw = await promptTextOrCancel(prompts, {
        message: "Route alias name (used as freerouter/<name>)",
        placeholder: "coding",
        validate: (value) => {
          const trimmed = value.trim();
          const parsed = routeNameSchema.safeParse(trimmed);
          if (!parsed.success) {
            return "Route name must match [a-zA-Z0-9._-]+ (no slashes).";
          }
          if (Object.hasOwn(state.config.routes, trimmed)) {
            return `Route "freerouter/${trimmed}" already exists.`;
          }
          return undefined;
        },
      });
      if (nameRaw === CANCEL_SENTINEL) return false;
      const routeName = nameRaw.trim();
      const result = await editCandidateListFlow(
        `freerouter/${routeName}`,
        [],
        state,
        models,
        prompts,
        screen,
        false,
        async (nextList) => {
          setNamedRoute(state, routeName, nextList);
          await persistSetup();
        },
      );
      if (result.action === "cancel") return false;
      if (result.action === "save") {
        setNamedRoute(state, routeName, result.list);
        if (hasUnsavedChanges(state)) {
          await persistSetup();
        }
      }
      continue;
    }

    if (choice.startsWith("route:")) {
      const routeName = choice.slice("route:".length);
      const current = state.config.routes[routeName] ?? [];
      const result = await editCandidateListFlow(
        `freerouter/${routeName}`,
        current,
        state,
        models,
        prompts,
        screen,
        true,
        async (nextList) => {
          setNamedRoute(state, routeName, nextList);
          await persistSetup();
        },
      );
      if (result.action === "cancel") return false;
      if (result.action === "delete") {
        deleteNamedRoute(state, routeName);
        await persistSetup();
      } else if (result.action === "save") {
        setNamedRoute(state, routeName, result.list);
        if (hasUnsavedChanges(state)) {
          await persistSetup();
        }
      }
    }
  }
}

export async function runSetupSession(options: RunSetupOptions = {}): Promise<RunSetupResult> {
  const isTty = options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!isTty) {
    throw new BadArgumentsError("`freerouter setup` requires an interactive terminal (TTY).");
  }

  const prompts = options.prompts ?? createClackPrompts();
  const modelPicker = options.modelPicker ?? runModelPicker;
  const fetchModelsFn: FetchModelsFn =
    options.fetchModelsFn ?? ((fetchOpts) => fetchProviderModels(fetchOpts));
  await warnLegacyKeyFile();
  let config: Config;
  try {
    config = await loadConfig();
  } catch (error) {
    if (error instanceof ConfigNotFoundError) {
      config = createDefaultConfig();
    } else {
      throw error;
    }
  }
  const screen: SetupScreen = { notices: [] };
  const { providers, warnings, shippedIds, userIds } = await loadProviderSources();
  for (const warning of warnings) {
    pushNotice(screen, { kind: "warn", message: warning });
  }

  const db = openDatabase();
  let baseModels: ModelRow[];
  try {
    baseModels = listModels(db);
  } finally {
    db.close();
  }

  const envProviderIds = new Set<string>();
  for (const provider of providers) {
    if (provider.key_env && process.env[provider.key_env]) {
      envProviderIds.add(provider.id);
    }
  }

  const storedKeys = await readStoredKeys(providers.map((provider) => provider.id));

  const state = createSetupState({
    config,
    providers,
    shippedProviderIds: shippedIds,
    userProviderIds: userIds,
    storedKeys,
    envProviderIds,
  });

  let anySaved = false;
  const persistSetup: PersistSetupFn = async () => {
    try {
      const result = await commitSetupState(state, options.commitOptions);
      for (const warning of result.warnings) {
        pushNotice(screen, { kind: "warn", message: warning });
      }
      baseModels = reconcileCommittedState(state, baseModels);
      anySaved = true;
      return true;
    } catch (error) {
      pushNotice(screen, {
        kind: "error",
        message: `Save failed: ${errorMessage(error)}`,
      });
      return false;
    }
  };

  if (!prompts.clearScreen) {
    prompts.intro("FreeRouter Setup");
  }

  const closeOutro = () => {
    prompts.outro(
      anySaved
        ? "Setup closed. Restart `freerouter start` if it is running to load the new settings."
        : "Setup closed.",
    );
  };

  while (true) {
    renderMenuScreen(prompts, screen);
    const allProviders = effectiveProviders(state);
    const currentModels = mergeEffectiveModels(baseModels, state);
    const enabledProviderCount = allProviders.filter(
      (provider) => !state.config.disabled_providers.includes(provider.id),
    ).length;
    const enabledModelCount = activeEnabledModels(state, currentModels).length;
    const routeCount = Object.keys(state.config.routes).length;

    const choice = await prompts.select<
      "providers" | "models" | "routing" | "fallback" | "compression" | "exit"
    >({
      message: "Select configuration section",
      options: [
        {
          value: "providers",
          label: "Configure providers",
          hint: `${enabledProviderCount}/${allProviders.length} enabled`,
        },
        {
          value: "models",
          label: "Configure models",
          hint: `${enabledModelCount} enabled, default: ${state.config.default_model ?? "unset"}`,
        },
        {
          value: "routing",
          label: "Configure custom routes (freerouter/<name>)",
          hint: `${routeCount} custom route(s)`,
        },
        {
          value: "fallback",
          label: "Configure fallback",
          hint: `${state.config.fallback ? "enabled" : "disabled"} | order: ${state.config.chain.length}`,
        },
        {
          value: "compression",
          label: "Compression: not implemented",
          hint: "unavailable",
        },
        {
          value: "exit",
          label: "Exit",
          hint: "changes apply in real time",
        },
      ],
    });

    if (prompts.isCancel(choice)) {
      closeOutro();
      return { saved: anySaved, cancelled: true };
    }

    if (choice === "providers") {
      const ok = await configureProvidersFlow(state, prompts, screen, fetchModelsFn, persistSetup);
      if (!ok) {
        closeOutro();
        return { saved: anySaved, cancelled: true };
      }
      continue;
    }

    if (choice === "models") {
      const ok = await configureModelsFlow(state, currentModels, screen, modelPicker, persistSetup);
      if (!ok) {
        closeOutro();
        return { saved: anySaved, cancelled: true };
      }
      continue;
    }

    if (choice === "routing") {
      const ok = await configureRoutingFlow(state, currentModels, prompts, screen, persistSetup);
      if (!ok) {
        closeOutro();
        return { saved: anySaved, cancelled: true };
      }
      continue;
    }

    if (choice === "fallback") {
      const ok = await configureFallbackFlow(state, currentModels, prompts, screen, persistSetup);
      if (!ok) {
        closeOutro();
        return { saved: anySaved, cancelled: true };
      }
      continue;
    }

    if (choice === "compression") {
      pushNotice(screen, {
        kind: "note",
        message: "Compression is not implemented yet. No compression setting was changed.",
        title: "Compression",
      });
      continue;
    }

    if (choice === "exit") {
      closeOutro();
      return { saved: anySaved, cancelled: false };
    }
  }
}

export function setupCommand(): Command {
  return new Command("setup").description("Interactive configuration wizard").action(async () => {
    await runSetupSession();
  });
}
