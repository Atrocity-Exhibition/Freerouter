import type { Config, RoutingStrategy } from "../config/schema";
import { maskKey, readStoredKeys, type StagedKeyChange, type StoredKey } from "../keys/store";
import type { Provider } from "../registry/schema";
import type { ModelRow } from "../store/models";
import type { NormalizedModel } from "../sync/normalize";

export interface SetupState {
  initialConfig: Config;
  config: Config;
  baseProviders: Provider[];
  shippedProviderIds: Set<string>;
  userProviderIds: Set<string>;
  stagedProviders: Map<string, Provider>;
  deletedProviders: Set<string>;
  stagedKeys: Map<string, StagedKeyChange>;
  stagedModels: Map<string, NormalizedModel[]>;
  storedKeys: Map<string, StoredKey>;
  envProviderIds: Set<string>;
}

export interface CreateSetupStateInput {
  config: Config;
  providers?: Provider[];
  shippedProviderIds?: Set<string>;
  userProviderIds?: Set<string>;
  storedKeys?: Map<string, StoredKey>;
  envProviderIds?: Set<string>;
}

export interface EffectiveKeyStatus {
  status: "staged" | "deleted" | "env" | "keychain" | "file" | "missing";
  masked?: string;
  envOverridesStored: boolean;
}

function cloneConfig(config: Config): Config {
  const clonedRoutes: Record<string, string[]> = {};
  for (const [name, targets] of Object.entries(config.routes)) {
    clonedRoutes[name] = [...targets];
  }
  return {
    ...config,
    chain: [...config.chain],
    auto_disabled: [...config.auto_disabled],
    disabled_providers: [...config.disabled_providers],
    disabled_models: [...config.disabled_models],
    routes: clonedRoutes,
    route_strategies: { ...config.route_strategies },
  };
}

function uniqueSorted(values: string[]): string[] {
  return Array.from(new Set(values)).sort((a, b) => a.localeCompare(b));
}

export function createSetupState(input: CreateSetupStateInput): SetupState {
  const providers = [...(input.providers ?? [])];
  const userProviderIds = new Set(input.userProviderIds ?? []);
  const shippedProviderIds = new Set(
    input.shippedProviderIds ??
      providers
        .filter((provider) => !userProviderIds.has(provider.id))
        .map((provider) => provider.id),
  );
  return {
    initialConfig: cloneConfig(input.config),
    config: cloneConfig(input.config),
    baseProviders: providers,
    shippedProviderIds,
    userProviderIds,
    stagedProviders: new Map(),
    deletedProviders: new Set(),
    stagedKeys: new Map(),
    stagedModels: new Map(),
    storedKeys: new Map(input.storedKeys ?? []),
    envProviderIds: new Set(input.envProviderIds ?? []),
  };
}

export function hasUnsavedChanges(state: SetupState): boolean {
  if (state.stagedProviders.size > 0) return true;
  if (state.deletedProviders.size > 0) return true;
  if (state.stagedKeys.size > 0) return true;
  if (state.stagedModels.size > 0) return true;
  return JSON.stringify(state.config) !== JSON.stringify(state.initialConfig);
}

/** Number of distinct pending edits, used for the save/cancel menu labels. */
export function unsavedChangeCount(state: SetupState): number {
  let count =
    state.stagedProviders.size +
    state.deletedProviders.size +
    state.stagedKeys.size +
    state.stagedModels.size;
  for (const key of Object.keys(state.config) as Array<keyof Config>) {
    if (JSON.stringify(state.config[key]) !== JSON.stringify(state.initialConfig[key])) {
      count += 1;
    }
  }
  return count;
}

export function effectiveProviders(state: SetupState): Provider[] {
  const map = new Map<string, Provider>();
  for (const provider of state.baseProviders) {
    if (state.deletedProviders.has(provider.id) && !state.shippedProviderIds.has(provider.id)) {
      continue;
    }
    map.set(provider.id, provider);
  }
  for (const [id, provider] of state.stagedProviders.entries()) {
    map.set(id, provider);
  }
  return Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Fold committed staged changes into the base snapshot so subsequent real-time
 * edits in the same setup session start from a clean diff.
 */
export async function reconcileCommittedState(
  state: SetupState,
  baseModels: ModelRow[],
): Promise<ModelRow[]> {
  const nextModels = mergeEffectiveModels(baseModels, state);
  const storedAfterCommit = await readStoredKeys([...state.stagedKeys.keys()]);
  state.baseProviders = effectiveProviders(state);
  for (const id of state.deletedProviders) {
    state.userProviderIds.delete(id);
  }
  for (const id of state.stagedProviders.keys()) {
    state.userProviderIds.add(id);
  }
  for (const [id, change] of state.stagedKeys.entries()) {
    if (change.action === "delete") {
      state.storedKeys.delete(id);
    } else {
      state.storedKeys.set(
        id,
        storedAfterCommit.get(id) ?? {
          key: change.key,
          source: state.storedKeys.get(id)?.source ?? "file",
        },
      );
    }
  }
  state.stagedProviders.clear();
  state.deletedProviders.clear();
  state.stagedKeys.clear();
  state.stagedModels.clear();
  state.initialConfig = cloneConfig(state.config);
  return nextModels;
}

export function effectiveKeyStatus(state: SetupState, providerId: string): EffectiveKeyStatus {
  const envOverridesStored = state.envProviderIds.has(providerId);
  const staged = state.stagedKeys.get(providerId);
  if (staged?.action === "set") {
    return {
      status: "staged",
      masked: maskKey(staged.key),
      envOverridesStored,
    };
  }
  if (staged?.action === "delete") {
    return {
      status: "deleted",
      envOverridesStored,
    };
  }
  if (envOverridesStored) {
    return {
      status: "env",
      envOverridesStored: false,
    };
  }
  const stored = state.storedKeys.get(providerId);
  if (stored) {
    return {
      status: stored.source,
      masked: maskKey(stored.key),
      envOverridesStored: false,
    };
  }
  return {
    status: "missing",
    envOverridesStored: false,
  };
}

export function toggleProviderDisabled(state: SetupState, id: string, disabled?: boolean): boolean {
  const currentlyDisabled = state.config.disabled_providers.includes(id);
  const nextDisabled = disabled ?? !currentlyDisabled;
  if (nextDisabled) {
    state.config.disabled_providers = uniqueSorted([...state.config.disabled_providers, id]);
  } else {
    state.config.disabled_providers = state.config.disabled_providers.filter((item) => item !== id);
  }
  return nextDisabled;
}

export function stageProviderKey(state: SetupState, id: string, key: string): void {
  state.stagedKeys.set(id, { action: "set", key });
}

export function stageProviderModels(
  state: SetupState,
  id: string,
  models: NormalizedModel[],
): void {
  state.stagedModels.set(id, [...models]);
}

export function mergeEffectiveModels(
  baseModels: ModelRow[],
  state: SetupState,
  nowIso = new Date().toISOString(),
): ModelRow[] {
  const removedProviders = new Set<string>();
  for (const id of state.deletedProviders) {
    if (!state.shippedProviderIds.has(id) && !state.stagedProviders.has(id)) {
      removedProviders.add(id);
    }
  }

  const kept = baseModels.filter(
    (model) => !removedProviders.has(model.provider) && !state.stagedModels.has(model.provider),
  );

  for (const [provider, models] of state.stagedModels.entries()) {
    if (removedProviders.has(provider)) continue;
    for (const model of models) {
      kept.push({
        provider,
        model_id: model.id,
        context_length: model.contextLength,
        supports_tools: model.supportsTools === null ? null : model.supportsTools ? 1 : 0,
        synced_at: nowIso,
      });
    }
  }

  return kept.sort((a, b) => {
    const providerCmp = a.provider.localeCompare(b.provider);
    return providerCmp !== 0 ? providerCmp : a.model_id.localeCompare(b.model_id);
  });
}

export function stageProviderAdd(state: SetupState, provider: Provider, key?: string): void {
  state.stagedProviders.set(provider.id, provider);
  state.deletedProviders.delete(provider.id);
  if (key !== undefined) {
    stageProviderKey(state, provider.id, key);
  }
}

export function stageProviderDelete(state: SetupState, id: string): void {
  const addedOnlyInMemory =
    state.stagedProviders.has(id) &&
    !state.baseProviders.some((provider) => provider.id === id) &&
    !state.userProviderIds.has(id);

  state.stagedProviders.delete(id);
  state.stagedModels.delete(id);

  if (state.userProviderIds.has(id)) {
    state.deletedProviders.add(id);
  }

  if (addedOnlyInMemory && !state.storedKeys.has(id)) {
    state.stagedKeys.delete(id);
  } else {
    state.stagedKeys.set(id, { action: "delete" });
  }
}

export function toggleModelDisabled(
  state: SetupState,
  canonicalModel: string,
  disabled?: boolean,
): boolean {
  const currentlyDisabled = state.config.disabled_models.includes(canonicalModel);
  const nextDisabled = disabled ?? !currentlyDisabled;
  if (nextDisabled) {
    state.config.disabled_models = uniqueSorted([...state.config.disabled_models, canonicalModel]);
  } else {
    state.config.disabled_models = state.config.disabled_models.filter(
      (item) => item !== canonicalModel,
    );
  }
  return nextDisabled;
}

export function toggleAutoModelDisabled(
  state: SetupState,
  canonicalModel: string,
  disabled?: boolean,
): boolean {
  const currentlyDisabled = state.config.auto_disabled.includes(canonicalModel);
  const nextDisabled = disabled ?? !currentlyDisabled;
  if (nextDisabled) {
    state.config.auto_disabled = uniqueSorted([...state.config.auto_disabled, canonicalModel]);
  } else {
    state.config.auto_disabled = state.config.auto_disabled.filter(
      (item) => item !== canonicalModel,
    );
  }
  return nextDisabled;
}

export function setAutoChain(state: SetupState, models: string[]): void {
  state.config.chain = [...models];
}

export function setAutoStrategy(state: SetupState, strategy: RoutingStrategy): void {
  state.config.auto_strategy = strategy;
}

export function setNamedRoute(state: SetupState, name: string, models: string[]): void {
  state.config.routes[name] = [...models];
}

export function setNamedRouteStrategy(
  state: SetupState,
  name: string,
  strategy: RoutingStrategy,
): void {
  state.config.route_strategies[name] = strategy;
}

export function deleteNamedRoute(state: SetupState, name: string): void {
  delete state.config.routes[name];
  delete state.config.route_strategies[name];
}
