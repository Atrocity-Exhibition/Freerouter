import type { Key } from "node:readline";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { styleText } from "node:util";
import * as clack from "@clack/prompts";
import { Command } from "commander";
import { loadConfig } from "../../config/load";
import {
  type Config,
  createDefaultConfig,
  type RoutingStrategy,
  routeNameSchema,
} from "../../config/schema";
import { forwardChatCompletion } from "../../gateway/chat";
import { warnLegacyKeyFile } from "../../keys/key-file";
import { readStoredKeys } from "../../keys/store";
import { isFreeModel } from "../../registry/free-rules";
import { loadProviderSources } from "../../registry/load";
import type { FreeRule, Provider } from "../../registry/schema";
import { validateNewProviderId } from "../../registry/user-providers";
import { listRoutingStrategies } from "../../router/strategy";
import { type CommitSetupOptions, commitSetupState } from "../../setup/commit";
import {
  type ModelPickerFn,
  type ModelPickerTestHooks,
  type ModelPickerTestResult,
  runModelPicker,
} from "../../setup/model-picker";
import { type OrderPickerFn, runOrderPicker } from "../../setup/order-picker";
import {
  defaultRoutesPath,
  mergeRoutes,
  readRoutesFile,
  resolveUserPath,
  routesSnapshot,
  writeRoutesFile,
} from "../../setup/routes-io";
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
  setAutoStrategy,
  setNamedRoute,
  setNamedRouteStrategy,
  stageProviderAdd,
  stageProviderDelete,
  stageProviderKey,
  stageProviderModels,
  toggleAutoModelDisabled,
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
  progress?(options: { max: number }): SetupProgress;
  isCancel(value: unknown): boolean;
  isBack?(value: unknown): boolean;
}

export interface SetupProgress {
  start(message?: string): void;
  advance(step?: number, message?: string): void;
  stop(message?: string): void;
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
  orderPicker?: OrderPickerFn;
}

export interface RunSetupResult {
  saved: boolean;
  cancelled: boolean;
}

const CANCEL_SENTINEL = Symbol("setup-cancel");
const BACK_SENTINEL = Symbol("setup-back");

let escapeAliasSuppressCount = 0;
let savedEscapeAlias: "cancel" | "up" | "down" | "left" | "right" | "space" | "enter" | undefined;

async function withoutClackEscapeAlias<T>(fn: () => Promise<T>): Promise<T> {
  if (escapeAliasSuppressCount === 0) {
    savedEscapeAlias = clack.settings.aliases.get("escape");
    clack.settings.aliases.delete("escape");
  }
  escapeAliasSuppressCount += 1;
  try {
    return await fn();
  } finally {
    escapeAliasSuppressCount -= 1;
    if (escapeAliasSuppressCount === 0) {
      if (savedEscapeAlias !== undefined) {
        clack.settings.aliases.set("escape", savedEscapeAlias);
      }
      savedEscapeAlias = undefined;
    }
  }
}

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

  const onKeypress = (_str: string | undefined, key: Key) => {
    if (key?.name === "escape" && options.backValue !== undefined) {
      wentBack = true;
      controller.abort();
    }
  };

  source.on("data", onData);
  proxy.on("keypress", onKeypress);
  source.resume();
  try {
    const result = await withoutClackEscapeAlias(() =>
      clack.select({
        message:
          options.backValue !== undefined
            ? `${options.message}  ←/esc back • →/enter select`
            : options.message,
        options: options.options as never,
        input: proxy,
        output,
        signal: controller.signal,
      }),
    );
    if (wentBack && options.backValue !== undefined) {
      return options.backValue;
    }
    return result as T | symbol;
  } finally {
    proxy.off("keypress", onKeypress);
    source.off("data", onData);
    source.pause?.();
    proxy.end();
  }
}

async function runClackPromptWithBack<T>(
  run: (input: Readable, output: Writable, signal: AbortSignal) => Promise<T | symbol>,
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
    proxy.write(chunk);
  };

  const onKeypress = (_str: string | undefined, key: Key) => {
    if (key?.name === "escape") {
      wentBack = true;
      controller.abort();
    }
  };

  source.on("data", onData);
  proxy.on("keypress", onKeypress);
  source.resume();
  try {
    const result = await withoutClackEscapeAlias(() => run(proxy, output, controller.signal));
    if (wentBack) {
      return BACK_SENTINEL;
    }
    return result;
  } finally {
    proxy.off("keypress", onKeypress);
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
      runClackPromptWithBack((input, output, signal) =>
        clack.multiselect({
          message: options.message,
          options: options.options as never,
          initialValues: options.initialValues as never,
          required: options.required,
          input,
          output,
          signal,
        }),
      ) as Promise<never>,
    text: (options) =>
      runClackPromptWithBack((input, output, signal) =>
        clack.text({
          ...options,
          input,
          output,
          signal,
          validate: options.validate
            ? (value: string | undefined) => options.validate?.(value ?? "")
            : undefined,
        }),
      ),
    password: (options) =>
      runClackPromptWithBack((input, output, signal) =>
        clack.password({
          ...options,
          mask: "*",
          input,
          output,
          signal,
          validate: options.validate
            ? (value: string | undefined) => options.validate?.(value ?? "")
            : undefined,
        }),
      ),
    confirm: (options) =>
      runClackPromptWithBack((input, output, signal) =>
        clack.confirm({
          ...options,
          input,
          output,
          signal,
        }),
      ),
    progress: (options) => clack.progress({ max: options.max, size: 24 }),
    isCancel: (value) => clack.isCancel(value),
    isBack: (value) => value === BACK_SENTINEL,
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

function isProviderUsable(state: SetupState, providerId: string): boolean {
  const provider = effectiveProviders(state).find((entry) => entry.id === providerId);
  if (!provider) {
    return false;
  }
  return !provider.key_env || isKeyConfigured(state, providerId);
}

function usableModels(state: SetupState, models: ModelRow[]): ModelRow[] {
  return models.filter((model) => isProviderUsable(state, model.provider));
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
): Promise<T | typeof CANCEL_SENTINEL | typeof BACK_SENTINEL> {
  const value = await prompts.select(options);
  if (prompts.isCancel(value)) {
    return CANCEL_SENTINEL;
  }
  if (prompts.isBack?.(value)) {
    return BACK_SENTINEL;
  }
  return value as T;
}

async function promptTextOrCancel(
  prompts: SetupPrompts,
  options: Parameters<SetupPrompts["text"]>[0],
): Promise<string | typeof CANCEL_SENTINEL | typeof BACK_SENTINEL> {
  const value = await prompts.text(options);
  if (prompts.isCancel(value)) {
    return CANCEL_SENTINEL;
  }
  if (prompts.isBack?.(value)) {
    return BACK_SENTINEL;
  }
  return String(value);
}

async function promptPasswordOrCancel(
  prompts: SetupPrompts,
  options: Parameters<SetupPrompts["password"]>[0],
): Promise<string | typeof CANCEL_SENTINEL | typeof BACK_SENTINEL> {
  const value = await prompts.password(options);
  if (prompts.isCancel(value)) {
    return CANCEL_SENTINEL;
  }
  if (prompts.isBack?.(value)) {
    return BACK_SENTINEL;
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
  if (id === BACK_SENTINEL) return true;
  const providerId = id.trim();

  const name = await promptTextOrCancel(prompts, {
    message: "Display name",
    placeholder: "My Provider",
    validate: (value) => (value.trim().length === 0 ? "Display name is required." : undefined),
  });
  if (name === CANCEL_SENTINEL) return false;
  if (name === BACK_SENTINEL) return true;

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
  if (baseUrl === BACK_SENTINEL) return true;

  const ruleType = await prompts.select<FreeRule["type"] | "__back__">({
    message: "Free model rule",
    backValue: "__back__",
    options: [
      { value: "suffix", label: "suffix", hint: "e.g. :free" },
      { value: "prefix", label: "prefix", hint: "e.g. free/" },
      { value: "allowlist", label: "allowlist", hint: "explicit model IDs" },
      { value: "price_zero", label: "price_zero", hint: "prompt and completion price == 0" },
      { value: "__back__", label: "Back" },
    ],
  });
  if (prompts.isCancel(ruleType)) return false;
  if (prompts.isBack?.(ruleType) || ruleType === "__back__") return true;

  let freeRule: FreeRule;
  if (ruleType === "suffix") {
    const suffix = await promptTextOrCancel(prompts, {
      message: "Model ID suffix",
      defaultValue: ":free",
      placeholder: ":free",
      validate: (value) => (value.trim().length === 0 ? "Suffix is required." : undefined),
    });
    if (suffix === CANCEL_SENTINEL) return false;
    if (suffix === BACK_SENTINEL) return true;
    freeRule = { type: "suffix", value: suffix.trim() };
  } else if (ruleType === "prefix") {
    const prefix = await promptTextOrCancel(prompts, {
      message: "Model ID prefix",
      defaultValue: "free/",
      placeholder: "free/",
      validate: (value) => (value.trim().length === 0 ? "Prefix is required." : undefined),
    });
    if (prefix === CANCEL_SENTINEL) return false;
    if (prefix === BACK_SENTINEL) return true;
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
    if (allowlistRaw === BACK_SENTINEL) return true;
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
  if (keyEnv === BACK_SENTINEL) return true;

  const secret = await promptPasswordOrCancel(prompts, {
    message: "API key (optional, leave empty to skip)",
  });
  if (secret === CANCEL_SENTINEL) return false;
  if (secret === BACK_SENTINEL) return true;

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

function formatProviderRule(rule: FreeRule): string {
  switch (rule.type) {
    case "suffix":
      return `suffix "${rule.value}"`;
    case "prefix":
      return `prefix "${rule.value}"`;
    case "allowlist":
      return `allowlist (${rule.value.length} model(s))`;
    case "price_zero":
      return "prompt and completion price == 0";
  }
}

function formatProviderLimits(limits?: Provider["limits"]): string | undefined {
  if (!limits) return undefined;
  const parts: string[] = [];
  if (limits.requests_per_second !== undefined) {
    parts.push(`${limits.requests_per_second} RPS`);
  }
  if (limits.requests_per_minute !== undefined) {
    parts.push(`${limits.requests_per_minute} RPM`);
  }
  if (limits.requests_per_day !== undefined) {
    parts.push(`${limits.requests_per_day} RPD`);
  }
  if (limits.tokens_per_day !== undefined) {
    parts.push(`${limits.tokens_per_day} tokens/day`);
  }
  if (limits.note) {
    parts.push(limits.note);
  }
  return parts.length > 0 ? parts.join(" • ") : undefined;
}

function formatProviderHint(provider: Provider): string | undefined {
  const parts: string[] = [];
  if (provider.limits?.requests_per_second !== undefined) {
    parts.push(`${provider.limits.requests_per_second} RPS`);
  }
  if (provider.limits?.requests_per_minute !== undefined) {
    parts.push(`${provider.limits.requests_per_minute} RPM`);
  }
  if (provider.limits?.requests_per_day !== undefined) {
    parts.push(`${provider.limits.requests_per_day} RPD`);
  }
  if (isTightDailyQuotaProvider(provider)) {
    parts.push("tight quota");
  }
  if (provider.caveats && provider.caveats.length > 0) {
    parts.push("caveats");
  }
  return parts.length > 0 ? parts.join(" • ") : undefined;
}

function formatProviderDetails(state: SetupState, provider: Provider, cachedCount: number): string {
  const lines: string[] = [];
  if (provider.description) {
    lines.push(provider.description);
  }
  lines.push(`Free models: ${formatProviderRule(provider.free_rule)} (${cachedCount} cached)`);
  lines.push(
    `Key: ${provider.key_env ? `${formatKeyHint(state, provider)} (env: ${provider.key_env})` : "not required"}`,
  );
  if (provider.signup_url) {
    lines.push(`Signup: ${provider.signup_url}`);
  }
  const limitsText = formatProviderLimits(provider.limits);
  if (limitsText) {
    lines.push(`Limits: ${limitsText}`);
  }
  if (provider.caveats && provider.caveats.length > 0) {
    lines.push("Caveats:");
    for (const caveat of provider.caveats) {
      lines.push(`  - ${caveat}`);
    }
  }
  return lines.join("\n");
}

async function manageSingleProviderFlow(
  state: SetupState,
  provider: Provider,
  getModels: () => ModelRow[],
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
    const providerModels = getModels().filter((model) => model.provider === provider.id);
    prompts.note(
      formatProviderDetails(state, provider, providerModels.length),
      `${provider.id} (${provider.name})`,
    );

    const action = await prompts.select<
      "key" | "toggle" | "sync" | "test_models" | "remove" | "back"
    >({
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
        ...(providerModels.length > 0
          ? [
              {
                value: "test_models" as const,
                label: "Test cached models",
                hint: `${providerModels.length} cached model(s)`,
              },
            ]
          : []),
        {
          value: "remove",
          label: "Remove provider",
          hint: "disable locally or delete stored key/override",
        },
        { value: "back", label: "Back" },
      ],
    });
    if (prompts.isCancel(action)) return false;
    if (prompts.isBack?.(action) || action === "back") return true;

    if (action === "toggle") {
      toggleProviderDisabled(state, provider.id);
      await persistSetup();
      continue;
    }

    if (action === "sync") {
      const apiKey = setupProviderKey(state, provider);
      if (!apiKey && provider.key_env) {
        pushNotice(screen, {
          kind: "warn",
          message: `No key available for ${provider.id}. Set a key first, then sync.`,
          title: provider.id,
        });
        continue;
      }
      await autoSyncProvider(state, provider, apiKey ?? "", screen, fetchModelsFn);
      await persistSetup();
      continue;
    }

    if (action === "test_models") {
      if (providerModels.length === 0) {
        pushNotice(screen, {
          kind: "note",
          message: `No cached models found for ${provider.id}. Sync models first.`,
          title: provider.id,
        });
        continue;
      }
      if (!isProviderUsable(state, provider.id)) {
        pushNotice(screen, {
          kind: "warn",
          message: `No key available for ${provider.id}. Set a key first.`,
          title: provider.id,
        });
        continue;
      }
      const targets = canonicalModels(providerModels);
      const results = await runRouteUpdateTests(targets, state, prompts);
      const passed = results.filter((result) => result.ok).length;
      prompts.note(
        results
          .map(
            (result) =>
              `${result.ok ? "PASS" : result.skipped ? "SKIP" : "FAIL"}  ${result.model}  ${result.message}`,
          )
          .join("\n"),
        `Results: ${passed}/${results.length} passed`,
      );

      const failing = results
        .filter((result) => !result.ok && !result.skipped)
        .map((result) => result.model);
      if (failing.length === 0) {
        pushNotice(screen, {
          kind: "note",
          message: results.some((result) => result.skipped)
            ? "No failing models to disable (rate-limited models were skipped)."
            : "All tested models passed.",
          title: provider.id,
        });
        continue;
      }

      renderMenuScreen(prompts, screen);
      const chosen = await prompts.multiselect<string>({
        message: `Disable non-working models (${failing.length} failed)`,
        options: failing.map((model) => ({ value: model, label: model })),
        initialValues: failing,
        required: false,
      });
      if (prompts.isCancel(chosen)) return false;
      if (prompts.isBack?.(chosen) || !Array.isArray(chosen) || chosen.length === 0) {
        continue;
      }
      for (const model of chosen) {
        toggleModelDisabled(state, model, true);
      }
      await persistSetup();
      pushNotice(screen, {
        kind: "note",
        message: `Disabled ${chosen.length} non-working model(s).`,
        title: provider.id,
      });
      continue;
    }

    if (action === "key") {
      if (provider.key_env && process.env[provider.key_env]) {
        prompts.warn(
          `${provider.key_env} is currently set in the environment and will override stored keys.`,
        );
      }
      const secret = await promptPasswordOrCancel(prompts, {
        message: `API key for ${provider.id} (Esc or empty Enter to go back)`,
      });
      if (secret === CANCEL_SENTINEL) return false;
      if (secret === BACK_SENTINEL) continue;
      const trimmedSecret = secret.trim();
      if (trimmedSecret.length === 0) continue;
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
      if (prompts.isBack?.(confirmed) || !confirmed) continue;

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
  getModels: () => ModelRow[],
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
      ...providers.map((provider) => {
        const hint = formatProviderHint(provider);
        return {
          value: `provider:${provider.id}`,
          label: formatProviderLabel(state, provider),
          ...(hint !== undefined ? { hint } : {}),
        };
      }),
      { value: "back", label: "Back" },
    ];

    const choice = await promptSelectOrCancel<string>(prompts, {
      message: "Configure providers",
      options,
      backValue: "back",
    });
    if (choice === CANCEL_SENTINEL) return false;
    if (choice === BACK_SENTINEL || choice === "back") return true;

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
        getModels,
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

function isTightDailyQuotaProvider(provider: Provider): boolean {
  return Boolean(
    provider.limits?.tight_daily_quota ||
      (provider.limits?.requests_per_day !== undefined && provider.limits.requests_per_day <= 100),
  );
}

function providerMinIntervalMs(provider: Provider): number {
  const rpsInterval = provider.limits?.requests_per_second
    ? Math.ceil(1_000 / provider.limits.requests_per_second)
    : 0;
  const rpmInterval = provider.limits?.requests_per_minute
    ? Math.ceil(60_000 / provider.limits.requests_per_minute)
    : 0;
  return Math.max(rpsInterval, rpmInterval);
}

function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const parsed = Number(header.trim());
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return parsed;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function testSetupModels(
  models: string[],
  state: SetupState,
  hooks?: ModelPickerTestHooks,
): Promise<ModelPickerTestResult[]> {
  const providers = new Map(effectiveProviders(state).map((provider) => [provider.id, provider]));
  const sleep = hooks?.sleep ?? abortableSleep;
  const results: ModelPickerTestResult[] = [];
  const multiModel = models.length > 1;

  interface QueueEntry {
    canonical: string;
    modelId: string;
  }
  interface ProviderQueue {
    providerId: string;
    items: QueueEntry[];
  }

  const queuesByProvider = new Map<string, ProviderQueue>();
  for (const canonical of models) {
    const slash = canonical.indexOf("/");
    const providerId = slash > 0 ? canonical.slice(0, slash) : canonical;
    const modelId = slash > 0 ? canonical.slice(slash + 1) : "";
    let bucket = queuesByProvider.get(providerId);
    if (!bucket) {
      bucket = { providerId, items: [] };
      queuesByProvider.set(providerId, bucket);
    }
    bucket.items.push({ canonical, modelId });
  }

  const queues = [...queuesByProvider.values()];
  const nextAllowedAt = new Map<string, number>();
  const rateLimitedProviders = new Set<string>();
  const authFailedProviders = new Map<string, number>();
  let rrIndex = 0;

  while (queues.length > 0) {
    if (hooks?.signal?.aborted) {
      break;
    }

    const now = Date.now();
    let chosenIdx = -1;
    for (let offset = 0; offset < queues.length; offset += 1) {
      const idx = (rrIndex + offset) % queues.length;
      const queue = queues[idx];
      if (!queue) continue;
      if (
        rateLimitedProviders.has(queue.providerId) ||
        authFailedProviders.has(queue.providerId) ||
        (nextAllowedAt.get(queue.providerId) ?? 0) <= now
      ) {
        chosenIdx = idx;
        break;
      }
    }

    if (chosenIdx === -1) {
      let earliestIdx = 0;
      let earliestAt = Number.POSITIVE_INFINITY;
      for (let i = 0; i < queues.length; i += 1) {
        const queue = queues[i];
        if (!queue) continue;
        const allowedAt = nextAllowedAt.get(queue.providerId) ?? 0;
        if (allowedAt < earliestAt) {
          earliestAt = allowedAt;
          earliestIdx = i;
        }
      }
      const waitMs = Math.max(0, earliestAt - now);
      if (waitMs > 0) {
        await sleep(waitMs, hooks?.signal);
        if (hooks?.signal?.aborted) {
          break;
        }
      }
      chosenIdx = earliestIdx;
    }

    const queue = queues[chosenIdx];
    const item = queue?.items.shift();
    if (!queue || !item) {
      queues.splice(chosenIdx, 1);
      if (queues.length > 0) {
        rrIndex = chosenIdx % queues.length;
      }
      continue;
    }
    if (queue.items.length === 0) {
      queues.splice(chosenIdx, 1);
      if (queues.length > 0) {
        rrIndex = chosenIdx % queues.length;
      }
    } else {
      rrIndex = (chosenIdx + 1) % queues.length;
    }

    const { providerId } = queue;
    const { canonical, modelId } = item;

    if (rateLimitedProviders.has(providerId)) {
      const entry: ModelPickerTestResult = {
        model: canonical,
        ok: false,
        skipped: true,
        message: "skipped: provider rate-limited (429)",
      };
      results.push(entry);
      hooks?.onProgress?.(results.length, models.length, entry);
      continue;
    }

    const authStatus = authFailedProviders.get(providerId);
    if (authStatus !== undefined) {
      const entry: ModelPickerTestResult = {
        model: canonical,
        ok: false,
        skipped: true,
        message: `skipped: provider auth rejected (HTTP ${authStatus})`,
      };
      results.push(entry);
      hooks?.onProgress?.(results.length, models.length, entry);
      continue;
    }

    const provider = providers.get(providerId);
    if (!provider) {
      const entry: ModelPickerTestResult = {
        model: canonical,
        ok: false,
        message: "provider not found",
      };
      results.push(entry);
      hooks?.onProgress?.(results.length, models.length, entry);
      continue;
    }

    const apiKey = setupProviderKey(state, provider);
    if (!apiKey && provider.key_env) {
      const entry: ModelPickerTestResult = {
        model: canonical,
        ok: false,
        message: provider.key_env ? `missing key (${provider.key_env})` : "missing key",
      };
      results.push(entry);
      hooks?.onProgress?.(results.length, models.length, entry);
      continue;
    }

    const minIntervalMs = providerMinIntervalMs(provider);
    const sendAttempt = async () => {
      const { response } = await forwardChatCompletion({
        provider,
        modelId,
        body: {
          model: canonical,
          messages: [{ role: "user", content: MODEL_TEST_PROMPT }],
          stream: false,
        },
        apiKey: apiKey ?? "",
        timeoutMs: state.config.request_timeout_ms,
        signal: hooks?.signal,
      });
      const text = await response.text();
      return { response, text };
    };

    const started = Date.now();
    try {
      let { response, text } = await sendAttempt();
      if (response.status === 429) {
        const retryAfter = parseRetryAfterSeconds(response.headers.get("retry-after"));
        if (retryAfter !== undefined && retryAfter <= 5 && !hooks?.signal?.aborted) {
          await sleep(retryAfter * 1_000, hooks?.signal);
          if (hooks?.signal?.aborted) {
            break;
          }
          ({ response, text } = await sendAttempt());
        }
      }
      if (minIntervalMs > 0) {
        nextAllowedAt.set(providerId, Date.now() + minIntervalMs);
      }

      const latencyMs = Date.now() - started;
      if (response.status === 429) {
        if (multiModel) {
          rateLimitedProviders.add(providerId);
        }
        const entry: ModelPickerTestResult = {
          model: canonical,
          ok: false,
          skipped: true,
          message: "HTTP 429 rate-limited (skipped)",
          latencyMs,
        };
        results.push(entry);
        hooks?.onProgress?.(results.length, models.length, entry);
        continue;
      }

      if (!response.ok) {
        if ((response.status === 401 || response.status === 403) && multiModel) {
          authFailedProviders.set(providerId, response.status);
        }
        const detail = text.replace(/\s+/g, " ").trim();
        const entry: ModelPickerTestResult = {
          model: canonical,
          ok: false,
          message: detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`,
          latencyMs,
        };
        results.push(entry);
        hooks?.onProgress?.(results.length, models.length, entry);
        continue;
      }

      const reply = extractChatReply(text).trim();
      const ok = /\b2\b/.test(reply);
      const cleanReply = reply.replace(/\s+/g, " ").trim();
      const entry: ModelPickerTestResult = {
        model: canonical,
        ok,
        message: ok
          ? `ok (${latencyMs}ms): ${truncateText(reply, 80)}`
          : `expected 2, got: ${cleanReply}`,
        latencyMs,
      };
      results.push(entry);
      hooks?.onProgress?.(results.length, models.length, entry);
    } catch (error) {
      if (hooks?.signal?.aborted) {
        break;
      }
      if (minIntervalMs > 0) {
        nextAllowedAt.set(providerId, Date.now() + minIntervalMs);
      }
      const entry: ModelPickerTestResult = {
        model: canonical,
        ok: false,
        message: errorMessage(error),
        latencyMs: Date.now() - started,
      };
      results.push(entry);
      hooks?.onProgress?.(results.length, models.length, entry);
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
  hasHiddenCachedModels = false,
): Promise<boolean> {
  const pickerModels = canonicalModels(models);
  if (pickerModels.length === 0) {
    pushNotice(screen, {
      kind: "note",
      message: hasHiddenCachedModels
        ? "No models from configured providers. Add a provider API key first."
        : "No cached models found. Run `freerouter sync` first.",
      title: "Models",
    });
    return true;
  }

  const applySnapshot = async (snapshot: { disabled: string[] }) => {
    const nextDisabled = new Set(snapshot.disabled);
    for (const canonical of pickerModels) {
      toggleModelDisabled(state, canonical, nextDisabled.has(canonical));
    }
    if (hasUnsavedChanges(state)) {
      await persistSetup();
    }
  };

  const tightQuotaProviders = new Set(
    effectiveProviders(state)
      .filter((provider) => isTightDailyQuotaProvider(provider))
      .map((provider) => provider.id),
  );

  const result = await modelPicker({
    models: pickerModels,
    disabled: state.config.disabled_models,
    tightQuotaProviders,
    onTest: (targets, hooks) => testSetupModels(targets, state, hooks),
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
  orderPicker: OrderPickerFn,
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
        ? [{ value: "reorder", label: "Reorder models", hint: "grab & move with ↑/↓, t top, u/d" }]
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
    if (prompts.isBack?.(action) || action === "back") return { action: "save", list };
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
      if (chosen !== BACK_SENTINEL && chosen !== "__back__") {
        list.push(chosen);
        await onChange?.([...list]);
      }
      continue;
    }

    if (action === "reorder") {
      const staleModels = new Set(list.filter((entry) => !activeSet.has(entry)));
      const result = await orderPicker({
        title,
        models: list,
        staleModels,
        onChange: async (next) => {
          list.splice(0, list.length, ...next);
          await onChange?.([...list]);
        },
      });
      if (result.cancelled) return { action: "cancel" };
      list.splice(0, list.length, ...result.list);
      await onChange?.([...list]);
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
      if (!prompts.isBack?.(chosen) && chosen !== "__back__") {
        list.splice(Number(chosen), 1);
        await onChange?.([...list]);
      }
    }
  }
}

function routeHint(list: string[]): string {
  return list.length > 0 ? list.join(" -> ") : "empty";
}

async function runRouteUpdateTests(
  list: string[],
  state: SetupState,
  prompts: SetupPrompts,
): Promise<ModelPickerTestResult[]> {
  const progress = prompts.progress?.({ max: list.length });
  if (progress) {
    progress.start(`Testing ${list.length} model(s) (this may take a while)... (0/${list.length})`);
  } else {
    prompts.note(
      `Testing ${list.length} model(s) with: ${MODEL_TEST_PROMPT}\nThis makes one real request per model.`,
      "Update",
    );
  }

  let results: ModelPickerTestResult[];
  try {
    results = await testSetupModels(list, state, {
      onProgress: (completed, total, latest) => {
        const statusLabel = latest.skipped ? "skip" : latest.ok ? "ok" : "fail";
        progress?.advance(
          1,
          `Testing ${total} model(s) (${completed}/${total}) — ${latest.model}: ${statusLabel}`,
        );
      },
    });
  } catch (error) {
    progress?.stop(`Testing failed: ${errorMessage(error)}`);
    throw error;
  }

  const passed = results.filter((result) => result.ok).length;
  const skipped = results.filter((result) => result.skipped).length;
  progress?.stop(
    skipped > 0
      ? `Tested ${results.length} model(s): ${passed} passed, ${results.length - passed - skipped} failed, ${skipped} skipped.`
      : `Tested ${results.length} model(s): ${passed} passed, ${results.length - passed} failed.`,
  );
  return results;
}

async function updateRouteModelsFlow(
  list: string[],
  state: SetupState,
  prompts: SetupPrompts,
  screen: SetupScreen,
  onChange: (list: string[]) => Promise<void>,
): Promise<"done" | "cancel"> {
  if (list.length === 0) {
    pushNotice(screen, {
      kind: "note",
      message: "This route is empty. Add models before testing.",
      title: "Update",
    });
    return "done";
  }

  renderMenuScreen(prompts, screen);
  const results = await runRouteUpdateTests(list, state, prompts);
  const passed = results.filter((result) => result.ok).length;
  prompts.note(
    results
      .map(
        (result) =>
          `${result.ok ? "PASS" : result.skipped ? "SKIP" : "FAIL"}  ${result.model}  ${result.message}`,
      )
      .join("\n"),
    `Results: ${passed}/${results.length} passed`,
  );

  const failing = results
    .filter((result) => !result.ok && !result.skipped)
    .map((result) => result.model);
  if (failing.length === 0) {
    pushNotice(screen, {
      kind: "note",
      message: "All models passed. Nothing to remove.",
      title: "Update",
    });
    return "done";
  }

  renderMenuScreen(prompts, screen);
  const chosen = await prompts.multiselect<string>({
    message: `Remove non-working models (${failing.length} failed)`,
    options: failing.map((model) => ({ value: model, label: model })),
    initialValues: failing,
    required: false,
  });
  if (prompts.isCancel(chosen)) return "cancel";
  if (prompts.isBack?.(chosen) || !Array.isArray(chosen)) return "done";
  if (chosen.length === 0) return "done";

  const removed = new Set(chosen);
  await onChange(list.filter((model) => !removed.has(model)));
  pushNotice(screen, {
    kind: "note",
    message: `Removed ${chosen.length} non-working model(s).`,
    title: "Update",
  });
  return "done";
}

function activeAutoModels(state: SetupState, models: ModelRow[]): string[] {
  const enabled = activeEnabledModels(state, models);
  const enabledSet = new Set(enabled);
  const autoDisabled = new Set(state.config.auto_disabled);
  const ordered: string[] = [];
  const seen = new Set<string>();

  for (const canonical of state.config.chain) {
    if (!enabledSet.has(canonical) || autoDisabled.has(canonical) || seen.has(canonical)) {
      continue;
    }
    seen.add(canonical);
    ordered.push(canonical);
  }

  for (const canonical of enabled) {
    if (autoDisabled.has(canonical) || seen.has(canonical)) {
      continue;
    }
    seen.add(canonical);
    ordered.push(canonical);
  }

  return ordered;
}

async function editAutoPriorityFlow(
  state: SetupState,
  models: ModelRow[],
  screen: SetupScreen,
  orderPicker: OrderPickerFn,
  persistSetup: PersistSetupFn,
): Promise<"done" | "cancel"> {
  const ordered = activeAutoModels(state, models);
  if (ordered.length < 2 && state.config.chain.length === 0) {
    pushNotice(screen, {
      kind: "note",
      message: "Need at least 2 active models in free/auto to reorder.",
      title: "Priority order",
    });
    return "done";
  }

  const result = await orderPicker({
    title: "free/auto priority order",
    models: ordered,
    onChange: async (next) => {
      setAutoChain(state, next);
      await persistSetup();
    },
    onReset: async () => {
      setAutoChain(state, []);
      await persistSetup();
      return activeAutoModels(state, models);
    },
  });
  if (result.cancelled) return "cancel";

  if (!result.reset && JSON.stringify(result.list) !== JSON.stringify(ordered)) {
    setAutoChain(state, result.list);
    await persistSetup();
  }
  return "done";
}

async function updateAutoRouteModelsFlow(
  state: SetupState,
  models: ModelRow[],
  prompts: SetupPrompts,
  screen: SetupScreen,
  persistSetup: PersistSetupFn,
): Promise<"done" | "cancel"> {
  const list = activeAutoModels(state, models);
  if (list.length === 0) {
    pushNotice(screen, {
      kind: "note",
      message: "No active models in free/auto to test.",
      title: "Update",
    });
    return "done";
  }

  renderMenuScreen(prompts, screen);
  const results = await runRouteUpdateTests(list, state, prompts);
  const passed = results.filter((result) => result.ok).length;
  prompts.note(
    results
      .map(
        (result) =>
          `${result.ok ? "PASS" : result.skipped ? "SKIP" : "FAIL"}  ${result.model}  ${result.message}`,
      )
      .join("\n"),
    `Results: ${passed}/${results.length} passed`,
  );

  const failing = results
    .filter((result) => !result.ok && !result.skipped)
    .map((result) => result.model);
  if (failing.length === 0) {
    pushNotice(screen, {
      kind: "note",
      message: "All models passed. Nothing to disable.",
      title: "Update",
    });
    return "done";
  }

  renderMenuScreen(prompts, screen);
  const chosen = await prompts.multiselect<string>({
    message: `Disable non-working models in free/auto (${failing.length} failed)`,
    options: failing.map((model) => ({ value: model, label: model })),
    initialValues: failing,
    required: false,
  });
  if (prompts.isCancel(chosen)) return "cancel";
  if (prompts.isBack?.(chosen) || !Array.isArray(chosen)) return "done";
  if (chosen.length === 0) return "done";

  for (const model of chosen) {
    toggleAutoModelDisabled(state, model, true);
  }
  await persistSetup();
  pushNotice(screen, {
    kind: "note",
    message: `Disabled ${chosen.length} non-working model(s) in free/auto.`,
    title: "Update",
  });
  return "done";
}

async function selectStrategyFlow(
  title: string,
  currentStrategy: RoutingStrategy,
  prompts: SetupPrompts,
  screen: SetupScreen,
  onChange: (strategy: RoutingStrategy) => Promise<void>,
): Promise<"done" | "cancel"> {
  renderMenuScreen(prompts, screen);
  const strategies = listRoutingStrategies();
  const choice = await promptSelectOrCancel<string>(prompts, {
    message: `Select routing strategy for ${title}`,
    backValue: "__back__",
    options: [
      ...strategies.map((info) => ({
        value: info.id,
        label: info.id === currentStrategy ? `${info.id} (current)` : info.id,
        hint: info.description,
      })),
      { value: "__back__", label: "Back" },
    ],
  });
  if (choice === CANCEL_SENTINEL) return "cancel";
  if (choice !== BACK_SENTINEL && choice !== "__back__") {
    const selected = choice as RoutingStrategy;
    if (selected !== currentStrategy) {
      await onChange(selected);
    }
  }
  return "done";
}

async function editAutoRouteFlow(
  state: SetupState,
  models: ModelRow[],
  prompts: SetupPrompts,
  screen: SetupScreen,
  orderPicker: OrderPickerFn,
  persistSetup: PersistSetupFn,
): Promise<"back" | "cancel"> {
  while (true) {
    renderMenuScreen(prompts, screen);
    const enabled = activeEnabledModels(state, models);
    const ordered = activeAutoModels(state, models);
    const excludedCount = state.config.auto_disabled.length;

    const previewLines = ordered.slice(0, 15).map((entry, idx) => `${idx + 1}. ${entry}`);
    if (ordered.length > 15) {
      previewLines.push(`... and ${ordered.length - 15} more`);
    }
    if (excludedCount > 0) {
      previewLines.push(`(${excludedCount} disabled in free/auto)`);
    }
    if (previewLines.length > 0) {
      prompts.note(previewLines.join("\n"), `free/auto (strategy: ${state.config.auto_strategy})`);
    } else {
      prompts.note(
        "No active models available for free/auto. Re-enable models or sync a configured provider.",
        `free/auto (strategy: ${state.config.auto_strategy})`,
      );
    }

    const choice = await promptSelectOrCancel<string>(prompts, {
      message: "free/auto",
      backValue: "back",
      options: [
        {
          value: "disable",
          label: "Disable / enable models",
          hint: excludedCount > 0 ? `${excludedCount} disabled` : `all ${enabled.length} enabled`,
        },
        {
          value: "priority",
          label: "Priority order",
          hint:
            state.config.chain.length > 0
              ? `${state.config.chain.length} prioritized`
              : "default order",
        },
        {
          value: "strategy",
          label: "Strategy",
          hint: state.config.auto_strategy,
        },
        {
          value: "update",
          label: "Update",
          hint: "test all models and disable non-working ones",
        },
        { value: "back", label: "Back" },
      ],
    });
    if (choice === CANCEL_SENTINEL) return "cancel";
    if (choice === BACK_SENTINEL || choice === "back") return "back";

    if (choice === "disable") {
      const candidateSet = new Set([...enabled, ...state.config.auto_disabled]);
      const candidates = Array.from(candidateSet).sort((a, b) => a.localeCompare(b));
      if (candidates.length === 0) {
        pushNotice(screen, {
          kind: "note",
          message: "No active models available to configure.",
          title: "free/auto",
        });
        continue;
      }
      renderMenuScreen(prompts, screen);
      const chosen = await prompts.multiselect<string>({
        message: "Select models to disable in free/auto (space to toggle)",
        options: candidates.map((canonical) => ({
          value: canonical,
          label: canonical,
          hint: enabled.includes(canonical) ? undefined : "not in active cache",
        })),
        initialValues: [...state.config.auto_disabled],
        required: false,
      });
      if (prompts.isCancel(chosen)) return "cancel";
      if (prompts.isBack?.(chosen) || !Array.isArray(chosen)) continue;

      const nextDisabled = new Set(chosen);
      for (const canonical of candidates) {
        toggleAutoModelDisabled(state, canonical, nextDisabled.has(canonical));
      }
      await persistSetup();
      continue;
    }

    if (choice === "priority") {
      const outcome = await editAutoPriorityFlow(state, models, screen, orderPicker, persistSetup);
      if (outcome === "cancel") return "cancel";
      continue;
    }

    if (choice === "strategy") {
      const outcome = await selectStrategyFlow(
        "free/auto",
        state.config.auto_strategy,
        prompts,
        screen,
        async (strategy) => {
          setAutoStrategy(state, strategy);
          await persistSetup();
        },
      );
      if (outcome === "cancel") return "cancel";
      continue;
    }

    if (choice === "update") {
      const outcome = await updateAutoRouteModelsFlow(state, models, prompts, screen, persistSetup);
      if (outcome === "cancel") return "cancel";
    }
  }
}

async function editRouteFlow(
  title: string,
  initialList: string[],
  state: SetupState,
  models: ModelRow[],
  prompts: SetupPrompts,
  screen: SetupScreen,
  orderPicker: OrderPickerFn,
  options: {
    allowDelete?: boolean;
    strategy?: RoutingStrategy;
    onChange: (list: string[]) => Promise<void>;
    onStrategyChange?: (strategy: RoutingStrategy) => Promise<void>;
    onDelete?: () => Promise<void>;
  },
): Promise<"back" | "deleted" | "cancel"> {
  let list = [...initialList];
  let strategy = options.strategy ?? "priority";

  while (true) {
    renderMenuScreen(prompts, screen);
    const activeSet = new Set(canonicalModels(models));
    if (list.length > 0) {
      prompts.note(
        list
          .map((entry, idx) => {
            const stale = activeSet.has(entry) ? "" : " (not in active cache)";
            return `${idx + 1}. ${entry}${stale}`;
          })
          .join("\n"),
        `${title} (strategy: ${strategy})`,
      );
    }

    const choice = await promptSelectOrCancel<string>(prompts, {
      message: title,
      backValue: "back",
      options: [
        {
          value: "list",
          label: "Model list",
          hint:
            list.length > 0 ? `${list.length} model(s), add/reorder/remove` : "empty, add models",
        },
        ...(options.onStrategyChange
          ? [{ value: "strategy", label: "Strategy", hint: strategy }]
          : []),
        {
          value: "update",
          label: "Update",
          hint: "test all models and remove non-working ones",
        },
        ...(options.allowDelete ? [{ value: "delete", label: "Delete this route" }] : []),
        { value: "back", label: "Back" },
      ],
    });
    if (choice === CANCEL_SENTINEL) return "cancel";
    if (choice === BACK_SENTINEL || choice === "back") return "back";

    if (choice === "delete") {
      await options.onDelete?.();
      return "deleted";
    }

    if (choice === "list") {
      const result = await editCandidateListFlow(
        title,
        list,
        state,
        models,
        prompts,
        screen,
        false,
        orderPicker,
        async (next) => {
          list = [...next];
          await options.onChange(list);
        },
      );
      if (result.action === "cancel") return "cancel";
      if (result.action === "save") {
        list = [...result.list];
        await options.onChange(list);
      }
      continue;
    }

    if (choice === "strategy" && options.onStrategyChange) {
      const onStrategyChange = options.onStrategyChange;
      const outcome = await selectStrategyFlow(title, strategy, prompts, screen, async (next) => {
        strategy = next;
        await onStrategyChange(next);
      });
      if (outcome === "cancel") return "cancel";
      continue;
    }

    if (choice === "update") {
      const outcome = await updateRouteModelsFlow(list, state, prompts, screen, async (next) => {
        list = [...next];
        await options.onChange(list);
      });
      if (outcome === "cancel") return "cancel";
    }
  }
}

async function customRoutesFlow(
  state: SetupState,
  models: ModelRow[],
  prompts: SetupPrompts,
  screen: SetupScreen,
  orderPicker: OrderPickerFn,
  persistSetup: PersistSetupFn,
): Promise<boolean> {
  while (true) {
    renderMenuScreen(prompts, screen);
    const routeNames = Object.keys(state.config.routes).sort((a, b) => a.localeCompare(b));

    const choice = await promptSelectOrCancel<string>(prompts, {
      message: "Custom routes",
      backValue: "back",
      options: [
        {
          value: "create",
          label: "Create custom route",
          hint: "exposed as freerouter/<name>",
        },
        ...routeNames.map((name) => {
          const strategy = state.config.route_strategies[name] ?? "priority";
          const modelsHint = routeHint(state.config.routes[name] ?? []);
          return {
            value: `route:${name}`,
            label: `freerouter/${name}`,
            hint: strategy === "priority" ? modelsHint : `${strategy} · ${modelsHint}`,
          };
        }),
        { value: "back", label: "Back" },
      ],
    });
    if (choice === CANCEL_SENTINEL) return false;
    if (choice === BACK_SENTINEL || choice === "back") return true;

    if (choice === "create") {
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
      if (nameRaw === BACK_SENTINEL) continue;
      const routeName = nameRaw.trim();
      setNamedRoute(state, routeName, []);
      await persistSetup();
      const result = await editRouteFlow(
        `freerouter/${routeName}`,
        [],
        state,
        models,
        prompts,
        screen,
        orderPicker,
        {
          allowDelete: true,
          strategy: state.config.route_strategies[routeName] ?? "priority",
          onChange: async (next) => {
            setNamedRoute(state, routeName, next);
            await persistSetup();
          },
          onStrategyChange: async (strategy) => {
            setNamedRouteStrategy(state, routeName, strategy);
            await persistSetup();
          },
          onDelete: async () => {
            deleteNamedRoute(state, routeName);
            await persistSetup();
          },
        },
      );
      if (result === "cancel") return false;
      continue;
    }

    if (choice.startsWith("route:")) {
      const routeName = choice.slice("route:".length);
      const result = await editRouteFlow(
        `freerouter/${routeName}`,
        state.config.routes[routeName] ?? [],
        state,
        models,
        prompts,
        screen,
        orderPicker,
        {
          allowDelete: true,
          strategy: state.config.route_strategies[routeName] ?? "priority",
          onChange: async (next) => {
            setNamedRoute(state, routeName, next);
            await persistSetup();
          },
          onStrategyChange: async (strategy) => {
            setNamedRouteStrategy(state, routeName, strategy);
            await persistSetup();
          },
          onDelete: async () => {
            deleteNamedRoute(state, routeName);
            await persistSetup();
          },
        },
      );
      if (result === "cancel") return false;
    }
  }
}

async function importExportRoutesFlow(
  state: SetupState,
  prompts: SetupPrompts,
  screen: SetupScreen,
  persistSetup: PersistSetupFn,
): Promise<boolean> {
  while (true) {
    renderMenuScreen(prompts, screen);
    const choice = await promptSelectOrCancel<string>(prompts, {
      message: "Import / export routes",
      backValue: "back",
      options: [
        {
          value: "export",
          label: "Export routes",
          hint: `JSON -> ${defaultRoutesPath()}`,
        },
        {
          value: "import",
          label: "Import routes",
          hint: "JSON, merged by route name",
        },
        { value: "back", label: "Back" },
      ],
    });
    if (choice === CANCEL_SENTINEL) return false;
    if (choice === BACK_SENTINEL || choice === "back") return true;

    if (choice === "export") {
      renderMenuScreen(prompts, screen);
      const pathRaw = await promptTextOrCancel(prompts, {
        message: "Export routes to file",
        defaultValue: defaultRoutesPath(),
        placeholder: defaultRoutesPath(),
        validate: (value) => (value.trim().length > 0 ? undefined : "Path is required."),
      });
      if (pathRaw === CANCEL_SENTINEL) return false;
      if (pathRaw === BACK_SENTINEL) continue;
      const path = resolveUserPath(pathRaw.trim() || defaultRoutesPath());
      try {
        await writeRoutesFile(path, routesSnapshot(state.config));
        pushNotice(screen, {
          kind: "note",
          message: `Exported ${state.config.chain.length} auto model(s) and ${Object.keys(state.config.routes).length} custom route(s) to ${path}.`,
          title: "Export",
        });
      } catch (error) {
        pushNotice(screen, {
          kind: "warn",
          message: `Export failed: ${errorMessage(error)}`,
          title: "Export",
        });
      }
      continue;
    }

    if (choice === "import") {
      renderMenuScreen(prompts, screen);
      const pathRaw = await promptTextOrCancel(prompts, {
        message: "Import routes from file",
        defaultValue: defaultRoutesPath(),
        placeholder: defaultRoutesPath(),
        validate: (value) => (value.trim().length > 0 ? undefined : "Path is required."),
      });
      if (pathRaw === CANCEL_SENTINEL) return false;
      if (pathRaw === BACK_SENTINEL) continue;
      const path = resolveUserPath(pathRaw.trim() || defaultRoutesPath());
      try {
        const incoming = await readRoutesFile(path);
        const merged = mergeRoutes(state.config, incoming);
        setAutoChain(state, merged.auto);
        state.config.auto_disabled = [...merged.auto_disabled];
        setAutoStrategy(state, merged.auto_strategy);
        state.config.routes = merged.routes;
        state.config.route_strategies = merged.route_strategies;
        await persistSetup();
        pushNotice(screen, {
          kind: "note",
          message: `Imported ${merged.auto.length} prioritized auto model(s), ${merged.auto_disabled.length} disabled auto model(s), and ${Object.keys(merged.routes).length} custom route(s) from ${path}.`,
          title: "Import",
        });
      } catch (error) {
        pushNotice(screen, {
          kind: "warn",
          message: `Import failed: ${errorMessage(error)}`,
          title: "Import",
        });
      }
    }
  }
}

async function configureRoutingFlow(
  state: SetupState,
  models: ModelRow[],
  prompts: SetupPrompts,
  screen: SetupScreen,
  orderPicker: OrderPickerFn,
  persistSetup: PersistSetupFn,
): Promise<boolean> {
  while (true) {
    renderMenuScreen(prompts, screen);
    const routeCount = Object.keys(state.config.routes).length;
    const autoCount = activeAutoModels(state, models).length;
    const autoExcluded = state.config.auto_disabled.length;

    const choice = await promptSelectOrCancel<string>(prompts, {
      message: "Configure routing",
      backValue: "back",
      options: [
        {
          value: "auto",
          label: "free/auto",
          hint:
            autoExcluded > 0
              ? `${state.config.auto_strategy}, ${autoCount} active, ${autoExcluded} disabled`
              : `${state.config.auto_strategy}, ${autoCount} active`,
        },
        {
          value: "custom",
          label: "Custom routes",
          hint: `${routeCount} route(s)`,
        },
        {
          value: "import_export",
          label: "Import / export routes",
          hint: "JSON file",
        },
        { value: "back", label: "Back" },
      ],
    });
    if (choice === CANCEL_SENTINEL) return false;
    if (choice === BACK_SENTINEL || choice === "back") return true;

    if (choice === "auto") {
      const result = await editAutoRouteFlow(
        state,
        models,
        prompts,
        screen,
        orderPicker,
        persistSetup,
      );
      if (result === "cancel") return false;
      continue;
    }

    if (choice === "custom") {
      const ok = await customRoutesFlow(state, models, prompts, screen, orderPicker, persistSetup);
      if (!ok) return false;
      continue;
    }

    if (choice === "import_export") {
      const ok = await importExportRoutesFlow(state, prompts, screen, persistSetup);
      if (!ok) return false;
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
  const orderPicker = options.orderPicker ?? runOrderPicker;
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
      baseModels = await reconcileCommittedState(state, baseModels);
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

  return withoutClackEscapeAlias(async () => {
    while (true) {
      renderMenuScreen(prompts, screen);
      const allProviders = effectiveProviders(state);
      const currentModels = mergeEffectiveModels(baseModels, state);
      const availableModels = usableModels(state, currentModels);
      const enabledProviderCount = allProviders.filter(
        (provider) => !state.config.disabled_providers.includes(provider.id),
      ).length;
      const enabledModelCount = activeEnabledModels(state, availableModels).length;

      const choice = await prompts.select<
        "providers" | "models" | "routing" | "compression" | "exit"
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
            hint: `${enabledModelCount} enabled`,
          },
          {
            value: "routing",
            label: "Configure routing",
          },
          {
            value: "compression",
            label: "Compression: not implemented",
            hint: "unavailable",
          },
          {
            value: "exit",
            label: "Exit",
          },
        ],
      });

      if (prompts.isCancel(choice)) {
        closeOutro();
        return { saved: anySaved, cancelled: true };
      }
      if (prompts.isBack?.(choice)) {
        continue;
      }

      if (choice === "providers") {
        const ok = await configureProvidersFlow(
          state,
          () => mergeEffectiveModels(baseModels, state),
          prompts,
          screen,
          fetchModelsFn,
          persistSetup,
        );
        if (!ok) {
          closeOutro();
          return { saved: anySaved, cancelled: true };
        }
        continue;
      }

      if (choice === "models") {
        const ok = await configureModelsFlow(
          state,
          availableModels,
          screen,
          modelPicker,
          persistSetup,
          currentModels.length > availableModels.length,
        );
        if (!ok) {
          closeOutro();
          return { saved: anySaved, cancelled: true };
        }
        continue;
      }

      if (choice === "routing") {
        const ok = await configureRoutingFlow(
          state,
          availableModels,
          prompts,
          screen,
          orderPicker,
          persistSetup,
        );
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
  });
}

export function setupCommand(): Command {
  return new Command("setup").description("Interactive configuration wizard").action(async () => {
    await runSetupSession();
  });
}
