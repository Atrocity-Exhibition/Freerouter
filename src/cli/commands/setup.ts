import * as clack from "@clack/prompts";
import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { type Config, createDefaultConfig, routeNameSchema } from "../../config/schema";
import { readStoredKeys } from "../../keys/store";
import { loadProviderSources } from "../../registry/load";
import type { FreeRule, Provider } from "../../registry/schema";
import { validateNewProviderId } from "../../registry/user-providers";
import { commitSetupState } from "../../setup/commit";
import {
  createSetupState,
  deleteNamedRoute,
  effectiveKeyStatus,
  effectiveProviders,
  hasUnsavedChanges,
  type SetupState,
  setAutoChain,
  setDefaultModel,
  setNamedRoute,
  stageProviderAdd,
  stageProviderDelete,
  stageProviderKey,
  toggleFallback,
  toggleModelDisabled,
  toggleProviderDisabled,
} from "../../setup/state";
import { openDatabase } from "../../store/db";
import { listModels, type ModelRow } from "../../store/models";
import { BadArgumentsError, ConfigNotFoundError } from "../../util/errors";

export interface SelectOption<T> {
  value: T;
  label: string;
  hint?: string;
}

export interface SetupPrompts {
  intro(title: string): void;
  outro(message: string): void;
  note(message: string, title?: string): void;
  warn(message: string): void;
  select<T>(options: { message: string; options: SelectOption<T>[] }): Promise<T | symbol>;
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

export interface RunSetupOptions {
  isTty?: boolean;
  prompts?: SetupPrompts;
}

export interface RunSetupResult {
  saved: boolean;
  cancelled: boolean;
}

const CANCEL_SENTINEL = Symbol("setup-cancel");

function createClackPrompts(): SetupPrompts {
  return {
    intro: (title) => clack.intro(title),
    outro: (message) => clack.outro(message),
    note: (message, title) => clack.note(message, title),
    warn: (message) => clack.log.warn(message),
    select: (options) =>
      clack.select({
        message: options.message,
        options: options.options as never,
      }),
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

async function addCustomProviderFlow(state: SetupState, prompts: SetupPrompts): Promise<boolean> {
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

  stageProviderAdd(state, provider, secret.trim().length > 0 ? secret.trim() : undefined);
  return true;
}

async function manageSingleProviderFlow(
  state: SetupState,
  provider: Provider,
  prompts: SetupPrompts,
): Promise<boolean> {
  while (true) {
    const disabled = state.config.disabled_providers.includes(provider.id);
    const keyInfo = effectiveKeyStatus(state, provider.id);
    if (keyInfo.envOverridesStored && provider.key_env) {
      prompts.note(
        `Environment variable ${provider.key_env} is active and overrides stored keys.`,
        provider.id,
      );
    }

    const action = await prompts.select<"toggle" | "key" | "remove" | "back">({
      message: `Manage provider: ${provider.id} (${provider.name})`,
      options: [
        {
          value: "toggle",
          label: disabled ? "Enable locally" : "Disable locally",
          hint: disabled ? "currently disabled" : "currently enabled",
        },
        {
          value: "key",
          label: "Set / replace API key",
          hint: formatKeyHint(state, provider),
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
      stageProviderKey(state, provider.id, secret.trim());
      continue;
    }

    if (action === "remove") {
      const removalChoice = await prompts.select<"disable" | "delete" | "back">({
        message: `Remove ${provider.id}`,
        options: [
          {
            value: "disable",
            label: "Disable locally",
            hint: "reversible; preserves stored key and local override",
          },
          {
            value: "delete",
            label: "Delete stored key and local override",
            hint: "permanent after Save and exit",
          },
          { value: "back", label: "Back" },
        ],
      });
      if (prompts.isCancel(removalChoice)) return false;
      if (removalChoice === "back") continue;

      if (removalChoice === "disable") {
        toggleProviderDisabled(state, provider.id, true);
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
        prompts.warn(
          `${provider.key_env} is still set in your shell environment and cannot be unset by FreeRouter.`,
        );
      }
      return true;
    }
  }
}

async function configureProvidersFlow(state: SetupState, prompts: SetupPrompts): Promise<boolean> {
  while (true) {
    const providers = effectiveProviders(state);
    const options: SelectOption<string>[] = [
      {
        value: "add",
        label: "Add custom provider",
        hint: "stages a user YAML file under ~/.freerouter/providers/",
      },
      ...providers.map((provider) => {
        const disabled = state.config.disabled_providers.includes(provider.id);
        const isUserOverride =
          (state.userProviderIds.has(provider.id) && !state.deletedProviders.has(provider.id)) ||
          state.stagedProviders.has(provider.id);
        const origin = isUserOverride ? "user override" : "shipped";
        return {
          value: `provider:${provider.id}`,
          label: `${provider.id} (${provider.name})`,
          hint: `${disabled ? "disabled" : "enabled"} | ${formatKeyHint(state, provider)} | ${origin}`,
        };
      }),
      { value: "back", label: "Back" },
    ];

    const choice = await promptSelectOrCancel<string>(prompts, {
      message: "Configure providers",
      options,
    });
    if (choice === CANCEL_SENTINEL) return false;
    if (choice === "back") return true;

    if (choice === "add") {
      const ok = await addCustomProviderFlow(state, prompts);
      if (!ok) return false;
      continue;
    }

    if (choice.startsWith("provider:")) {
      const providerId = choice.slice("provider:".length);
      const selected = effectiveProviders(state).find((provider) => provider.id === providerId);
      if (!selected) continue;
      const ok = await manageSingleProviderFlow(state, selected, prompts);
      if (!ok) return false;
    }
  }
}

async function configureModelsFlow(
  state: SetupState,
  models: ModelRow[],
  prompts: SetupPrompts,
): Promise<boolean> {
  const allActive = canonicalModels(models);

  while (true) {
    const action = await prompts.select<"toggle_disabled" | "set_default" | "back">({
      message: "Configure models",
      options: [
        {
          value: "toggle_disabled",
          label: "Disable / re-enable models",
          hint: `${state.config.disabled_models.length} disabled`,
        },
        {
          value: "set_default",
          label: "Set default model (free/default)",
          hint: state.config.default_model ?? "unset",
        },
        { value: "back", label: "Back" },
      ],
    });
    if (prompts.isCancel(action)) return false;
    if (action === "back") return true;

    if (action === "toggle_disabled") {
      if (allActive.length === 0) {
        prompts.note("No cached models found. Run `freerouter sync` first.", "Models");
        continue;
      }

      const activeSet = new Set(allActive);
      const currentDisabledActive = state.config.disabled_models.filter((item) =>
        activeSet.has(item),
      );
      const selected = await prompts.multiselect<string>({
        message: "Select models to disable (space to toggle, enter to confirm)",
        options: allActive.map((canonical) => ({
          value: canonical,
          label: canonical,
          hint: state.config.default_model === canonical ? "current default" : undefined,
        })),
        initialValues: currentDisabledActive,
        required: false,
      });
      if (prompts.isCancel(selected)) return false;

      const selectedSet = new Set(selected as string[]);
      for (const canonical of allActive) {
        toggleModelDisabled(state, canonical, selectedSet.has(canonical));
      }
      continue;
    }

    if (action === "set_default") {
      const enabled = activeEnabledModels(state, models);
      if (enabled.length === 0 && !state.config.default_model) {
        prompts.note("No active enabled models available.", "Default model");
        continue;
      }

      const options: SelectOption<string>[] = [
        ...enabled.map((canonical) => ({
          value: canonical,
          label: canonical,
          hint: state.config.default_model === canonical ? "current" : undefined,
        })),
        ...(state.config.default_model
          ? [{ value: "__clear__", label: "Clear default model" }]
          : []),
        { value: "__back__", label: "Back" },
      ];

      const chosen = await promptSelectOrCancel<string>(prompts, {
        message: "Select default model (free/default)",
        options,
      });
      if (chosen === CANCEL_SENTINEL) return false;
      if (chosen === "__back__") continue;
      if (chosen === "__clear__") {
        setDefaultModel(state, undefined);
      } else {
        setDefaultModel(state, chosen);
      }
    }
  }
}

async function editCandidateListFlow(
  title: string,
  initialList: string[],
  state: SetupState,
  models: ModelRow[],
  prompts: SetupPrompts,
  allowDeleteRoute: boolean,
): Promise<{ action: "save"; list: string[] } | { action: "delete" } | { action: "cancel" }> {
  const list = [...initialList];

  while (true) {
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
    });
    if (prompts.isCancel(action)) return { action: "cancel" };
    if (action === "back") return { action: "save", list };
    if (action === "delete_route") return { action: "delete" };
    if (action === "clear") {
      list.splice(0, list.length);
      continue;
    }

    if (action === "add") {
      const remaining = enabled.filter((item) => !list.includes(item));
      if (remaining.length === 0) {
        prompts.note("No additional active enabled models available to add.", title);
        continue;
      }
      const chosen = await promptSelectOrCancel<string>(prompts, {
        message: "Select model to append",
        options: [
          ...remaining.map((canonical) => ({ value: canonical, label: canonical })),
          { value: "__back__", label: "Back" },
        ],
      });
      if (chosen === CANCEL_SENTINEL) return { action: "cancel" };
      if (chosen !== "__back__") {
        list.push(chosen);
      }
      continue;
    }

    if (action === "move_up") {
      const chosen = await prompts.select<string>({
        message: "Select entry to move up",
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
        }
      }
      continue;
    }

    if (action === "remove") {
      const chosen = await prompts.select<string>({
        message: "Select entry to remove",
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
      }
    }
  }
}

async function configureRoutingFlow(
  state: SetupState,
  models: ModelRow[],
  prompts: SetupPrompts,
): Promise<boolean> {
  while (true) {
    const routeNames = Object.keys(state.config.routes).sort((a, b) => a.localeCompare(b));
    const options: SelectOption<string>[] = [
      {
        value: "chain",
        label: "Edit auto chain (free/auto)",
        hint: state.config.chain.length > 0 ? state.config.chain.join(" -> ") : "empty",
      },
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
      message: "Configure routing (chain & custom aliases)",
      options,
    });
    if (choice === CANCEL_SENTINEL) return false;
    if (choice === "back") return true;

    if (choice === "chain") {
      const result = await editCandidateListFlow(
        "Auto chain (free/auto)",
        state.config.chain,
        state,
        models,
        prompts,
        false,
      );
      if (result.action === "cancel") return false;
      if (result.action === "save") {
        setAutoChain(state, result.list);
      }
      continue;
    }

    if (choice === "create_route") {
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
        false,
      );
      if (result.action === "cancel") return false;
      if (result.action === "save") {
        setNamedRoute(state, routeName, result.list);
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
        true,
      );
      if (result.action === "cancel") return false;
      if (result.action === "delete") {
        deleteNamedRoute(state, routeName);
      } else if (result.action === "save") {
        setNamedRoute(state, routeName, result.list);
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
  let configExisted = true;
  let config: Config;
  try {
    config = await loadConfig();
  } catch (error) {
    if (error instanceof ConfigNotFoundError) {
      configExisted = false;
      config = createDefaultConfig();
    } else {
      throw error;
    }
  }
  const { providers, warnings, shippedIds, userIds } = await loadProviderSources();
  for (const warning of warnings) {
    prompts.warn(warning);
  }

  const db = openDatabase();
  let models: ModelRow[];
  try {
    models = listModels(db);
  } finally {
    db.close();
  }

  const envProviderIds = new Set<string>();
  for (const provider of providers) {
    if (provider.key_env && process.env[provider.key_env]) {
      envProviderIds.add(provider.id);
    }
  }

  const storedKeys = await readStoredKeys(
    providers.map((provider) => provider.id),
    { allowPrompt: true },
  );

  const state = createSetupState({
    config,
    providers,
    shippedProviderIds: shippedIds,
    userProviderIds: userIds,
    storedKeys,
    envProviderIds,
  });

  prompts.intro("FreeRouter Setup");

  while (true) {
    const allProviders = effectiveProviders(state);
    const enabledProviderCount = allProviders.filter(
      (provider) => !state.config.disabled_providers.includes(provider.id),
    ).length;
    const enabledModelCount = activeEnabledModels(state, models).length;
    const routeCount = Object.keys(state.config.routes).length;

    const choice = await prompts.select<
      "providers" | "models" | "routing" | "fallback" | "compression" | "save" | "cancel"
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
          label: "Configure routing (chain & custom aliases)",
          hint: `chain: ${state.config.chain.length}, routes: ${routeCount}`,
        },
        {
          value: "fallback",
          label: `Fallback: ${state.config.fallback ? "enabled" : "disabled"}`,
          hint: "toggle explicit-model fallback",
        },
        {
          value: "compression",
          label: "Compression: not implemented",
          hint: "unavailable",
        },
        {
          value: "save",
          label: "Save and exit",
          hint: hasUnsavedChanges(state) ? "unsaved changes" : "no changes",
        },
        {
          value: "cancel",
          label: "Cancel",
          hint: "discard unsaved changes",
        },
      ],
    });

    if (prompts.isCancel(choice)) {
      prompts.outro("Cancelled. No changes were saved.");
      return { saved: false, cancelled: true };
    }

    if (choice === "providers") {
      const ok = await configureProvidersFlow(state, prompts);
      if (!ok) {
        prompts.outro("Cancelled. No changes were saved.");
        return { saved: false, cancelled: true };
      }
      continue;
    }

    if (choice === "models") {
      const ok = await configureModelsFlow(state, models, prompts);
      if (!ok) {
        prompts.outro("Cancelled. No changes were saved.");
        return { saved: false, cancelled: true };
      }
      continue;
    }

    if (choice === "routing") {
      const ok = await configureRoutingFlow(state, models, prompts);
      if (!ok) {
        prompts.outro("Cancelled. No changes were saved.");
        return { saved: false, cancelled: true };
      }
      continue;
    }

    if (choice === "fallback") {
      toggleFallback(state);
      continue;
    }

    if (choice === "compression") {
      prompts.note(
        "Compression is not implemented yet. No compression setting was changed.",
        "Compression",
      );
      continue;
    }

    if (choice === "cancel") {
      if (hasUnsavedChanges(state)) {
        const confirmDiscard = await prompts.confirm({
          message: "Discard unsaved changes?",
          initialValue: false,
        });
        if (prompts.isCancel(confirmDiscard) || confirmDiscard) {
          prompts.outro("Cancelled. No changes were saved.");
          return { saved: false, cancelled: true };
        }
        continue;
      }
      prompts.outro("No changes were made.");
      return { saved: false, cancelled: true };
    }

    if (choice === "save") {
      if (!hasUnsavedChanges(state) && configExisted) {
        prompts.outro("No changes needed; exited.");
        return { saved: false, cancelled: false };
      }
      const result = await commitSetupState(state);
      for (const warning of result.warnings) {
        prompts.warn(warning);
      }
      prompts.outro("Configuration saved.");
      return { saved: true, cancelled: false };
    }
  }
}

export function setupCommand(): Command {
  return new Command("setup").description("Interactive configuration wizard").action(async () => {
    await runSetupSession();
  });
}
