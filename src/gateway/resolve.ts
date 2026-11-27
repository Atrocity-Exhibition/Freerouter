import type { DatabaseSync } from "node:sqlite";
import type { Config } from "../config/schema";
import type { Provider } from "../registry/schema";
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

export function resolveModel(
  db: DatabaseSync,
  providers: Provider[],
  config: Config,
  requested: string,
): ResolveResult {
  const alias = resolveAlias(requested, config);
  if ("error" in alias) {
    return { ok: false, code: "model_not_found", message: alias.error };
  }

  const target = alias.target;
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
    const suggestions = findSuggestions(db, providerId, modelId);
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
      canonical: `${providerId}/${modelId}`,
      provider,
      model,
    },
  };
}

function resolveAlias(requested: string, config: Config): { target: string } | { error: string } {
  if (requested === "free/default") {
    return config.default_model
      ? { target: config.default_model }
      : { error: "No default model set. Run `freerouter use <provider/model>`." };
  }
  if (requested === "free/auto") {
    const first = config.chain[0];
    return first
      ? { target: first }
      : { error: "No chain configured. Run `freerouter chain set <provider/model>`." };
  }
  return { target: requested };
}

function findSuggestions(db: DatabaseSync, providerId: string, modelId: string): string[] {
  const needle = modelId.toLowerCase();
  return listModels(db, { provider: providerId })
    .map((row) => row.model_id)
    .filter((candidate) => {
      const lower = candidate.toLowerCase();
      return lower.includes(needle) || needle.includes(lower);
    })
    .slice(0, 5)
    .map((candidate) => `${providerId}/${candidate}`);
}
