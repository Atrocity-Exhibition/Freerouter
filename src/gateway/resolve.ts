import type { DatabaseSync } from "node:sqlite";
import type { Config } from "../config/schema";
import type { Provider } from "../registry/schema";
import { RESERVED_PROVIDER_IDS } from "../registry/user-providers";
import { isCoolingDown } from "../store/cooldowns";
import { getActiveModel, listModels, type ModelRow } from "../store/models";

export interface ResolvedModel {
  requested: string;
  canonical: string;
  provider: Provider;
  model: ModelRow;
}

export interface ResolveFailure {
  ok: false;
  code: "model_not_found";
  message: string;
}

export type ResolveResult = { ok: true; value: ResolvedModel } | ResolveFailure;

export function isCanonicalModelId(value: string): boolean {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) {
    return false;
  }
  return !RESERVED_PROVIDER_IDS.has(value.slice(0, slash));
}

export function isModelEnabled(config: Config, canonical: string): boolean {
  const slash = canonical.indexOf("/");
  if (slash <= 0 || slash === canonical.length - 1) {
    return false;
  }
  const providerId = canonical.slice(0, slash);
  return (
    !config.disabled_providers.includes(providerId) && !config.disabled_models.includes(canonical)
  );
}

export function resolveModel(
  db: DatabaseSync,
  providers: Provider[],
  config: Config,
  requested: string,
): ResolveResult {
  if (requested === "free/default") {
    if (!config.default_model) {
      return {
        ok: false,
        code: "model_not_found",
        message: "No default model set. Run `freerouter use <provider/model>`.",
      };
    }
    return resolveCanonicalModel(db, providers, config, config.default_model, requested);
  }

  if (requested === "free/auto") {
    if (config.chain.length === 0) {
      return {
        ok: false,
        code: "model_not_found",
        message: "No chain configured. Run `freerouter chain set <provider/model>`.",
      };
    }
    return resolveFromCandidates(db, providers, config, config.chain, requested, "chain");
  }

  if (requested.startsWith("freerouter/")) {
    const name = requested.slice("freerouter/".length);
    const route = Object.hasOwn(config.routes, name) ? config.routes[name] : undefined;
    if (!route || route.length === 0) {
      return {
        ok: false,
        code: "model_not_found",
        message: `Custom route "${requested}" is not configured.`,
      };
    }
    return resolveFromCandidates(db, providers, config, route, requested, "route");
  }

  if (requested.startsWith("free/")) {
    return {
      ok: false,
      code: "model_not_found",
      message: `Unknown reserved alias "${requested}".`,
    };
  }

  return resolveCanonicalModel(db, providers, config, requested, requested);
}

export interface RoutePlan {
  requested: string;
  allowFallback: boolean;
  candidates: ResolvedModel[];
  skipped: Array<{ model: string; error: string }>;
}

export type PrepareRouteResult = { ok: true; value: RoutePlan } | ResolveFailure;

/**
 * Resolve every usable candidate for a request exactly once. This is the
 * single resolution pass used by the gateway router, so alias expansion,
 * disabled filtering, and cooldown checks are not repeated per attempt.
 */
export function prepareRoute(
  db: DatabaseSync,
  providers: Provider[],
  config: Config,
  requested: string,
): PrepareRouteResult {
  if (requested === "free/default") {
    if (!config.default_model) {
      return {
        ok: false,
        code: "model_not_found",
        message: "No default model set. Run `freerouter use <provider/model>`.",
      };
    }
    return planFromNames(
      db,
      providers,
      config,
      requested,
      [config.default_model, ...config.chain],
      true,
      "default",
    );
  }

  if (requested === "free/auto") {
    if (config.chain.length === 0) {
      return {
        ok: false,
        code: "model_not_found",
        message: "No chain configured. Run `freerouter chain set <provider/model>`.",
      };
    }
    return planFromNames(db, providers, config, requested, config.chain, true, "chain");
  }

  if (requested.startsWith("freerouter/")) {
    const name = requested.slice("freerouter/".length);
    const route = Object.hasOwn(config.routes, name) ? config.routes[name] : undefined;
    if (!route || route.length === 0) {
      return {
        ok: false,
        code: "model_not_found",
        message: `Custom route "${requested}" is not configured.`,
      };
    }
    return planFromNames(db, providers, config, requested, route, true, "route");
  }

  if (requested.startsWith("free/")) {
    return {
      ok: false,
      code: "model_not_found",
      message: `Unknown reserved alias "${requested}".`,
    };
  }

  // An explicit model must resolve before fallback is considered, so a typo
  // never silently routes to the chain.
  const resolved = resolveCanonicalModel(db, providers, config, requested, requested);
  if (!resolved.ok) {
    return resolved;
  }
  const names = config.fallback ? [requested, ...config.chain] : [requested];
  return planFromNames(db, providers, config, requested, names, config.fallback, "explicit");
}

function planFromNames(
  db: DatabaseSync,
  providers: Provider[],
  config: Config,
  requested: string,
  names: string[],
  allowFallback: boolean,
  kind: "default" | "chain" | "route" | "explicit",
): PrepareRouteResult {
  const unique = [...new Set(names)];
  const candidates: ResolvedModel[] = [];
  const skipped: Array<{ model: string; error: string }> = [];
  let firstFailure: ResolveFailure | undefined;
  let sawCooling = false;

  for (const name of unique) {
    const resolved = resolveCanonicalModel(db, providers, config, name, name);
    if (!resolved.ok) {
      firstFailure ??= resolved;
      continue;
    }
    const { provider, model } = resolved.value;
    if (isCoolingDown(db, provider.id, model.model_id)) {
      sawCooling = true;
      skipped.push({ model: name, error: "cooling down" });
      continue;
    }
    candidates.push(resolved.value);
  }

  if (candidates.length === 0 && kind !== "explicit") {
    if (unique.length === 1 && firstFailure && !sawCooling) {
      return firstFailure;
    }
    return {
      ok: false,
      code: "model_not_found",
      message: noCandidatesMessage(kind, requested),
    };
  }

  return { ok: true, value: { requested, allowFallback, candidates, skipped } };
}

function noCandidatesMessage(kind: "default" | "chain" | "route", requested: string): string {
  if (kind === "chain") {
    return `No active, non-cooling models available in chain for "${requested}".`;
  }
  if (kind === "route") {
    return `No active, non-cooling models available for custom route "${requested}".`;
  }
  return `No active, non-cooling models available for "${requested}".`;
}

function resolveFromCandidates(
  db: DatabaseSync,
  providers: Provider[],
  config: Config,
  candidates: string[],
  requested: string,
  kind: "chain" | "route",
): ResolveResult {
  let firstFailure: ResolveFailure | undefined;
  let sawCooling = false;
  for (const candidate of candidates) {
    const resolved = resolveCanonicalModel(db, providers, config, candidate, requested);
    if (!resolved.ok) {
      firstFailure ??= resolved;
      continue;
    }
    if (isCoolingDown(db, resolved.value.provider.id, resolved.value.model.model_id)) {
      sawCooling = true;
      continue;
    }
    return resolved;
  }
  if (candidates.length === 1 && firstFailure && !sawCooling) {
    return firstFailure;
  }
  return {
    ok: false,
    code: "model_not_found",
    message:
      kind === "chain"
        ? `No active, non-cooling models available in chain for "${requested}".`
        : `No active, non-cooling models available for custom route "${requested}".`,
  };
}

function resolveCanonicalModel(
  db: DatabaseSync,
  providers: Provider[],
  config: Config,
  target: string,
  requested: string,
): ResolveResult {
  const slash = target.indexOf("/");
  if (slash <= 0 || slash === target.length - 1) {
    return {
      ok: false,
      code: "model_not_found",
      message: `Model "${requested}" must be in provider/model form.`,
    };
  }

  const providerId = target.slice(0, slash);
  const modelId = target.slice(slash + 1);
  const canonical = `${providerId}/${modelId}`;

  if (RESERVED_PROVIDER_IDS.has(providerId)) {
    return {
      ok: false,
      code: "model_not_found",
      message: `Provider namespace "${providerId}" is reserved.`,
    };
  }

  if (config.disabled_providers.includes(providerId)) {
    return {
      ok: false,
      code: "model_not_found",
      message: `Provider "${providerId}" is disabled.`,
    };
  }

  if (config.disabled_models.includes(canonical)) {
    return {
      ok: false,
      code: "model_not_found",
      message: `Model "${canonical}" is disabled.`,
    };
  }

  const provider = providers.find((candidate) => candidate.id === providerId);
  if (!provider) {
    const known = providers.map((candidate) => candidate.id);
    return {
      ok: false,
      code: "model_not_found",
      message:
        known.length > 0
          ? `Unknown provider "${providerId}". Known providers: ${known.join(", ")}.`
          : `Unknown provider "${providerId}". No providers are configured.`,
    };
  }

  const model = getActiveModel(db, providerId, modelId);
  if (!model) {
    const suggestions = findSuggestions(db, config, providerId, modelId);
    const hint = suggestions.length > 0 ? ` Did you mean ${suggestions.join(", ")}?` : "";
    return {
      ok: false,
      code: "model_not_found",
      message: `Model "${target}" is not in the cache. Run \`freerouter sync ${providerId}\`.${hint}`,
    };
  }

  return {
    ok: true,
    value: {
      requested,
      canonical,
      provider,
      model,
    },
  };
}

function findSuggestions(
  db: DatabaseSync,
  config: Config,
  providerId: string,
  modelId: string,
): string[] {
  const needle = modelId.toLowerCase();
  return listModels(db, { provider: providerId })
    .map((row) => row.model_id)
    .filter((candidate) => isModelEnabled(config, `${providerId}/${candidate}`))
    .filter((candidate) => {
      const lower = candidate.toLowerCase();
      return lower.includes(needle) || needle.includes(lower);
    })
    .slice(0, 5)
    .map((candidate) => `${providerId}/${candidate}`);
}
