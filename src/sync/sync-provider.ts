import type { DatabaseSync } from "node:sqlite";
import { isFreeModel } from "../registry/free-rules";
import type { Provider } from "../registry/schema";
import { upsertModels } from "../store/models";
import { errorMessage, ProviderHttpError } from "../util/errors";
import { fetchProviderModels } from "./fetch-models";

export interface SyncProviderOptions {
  apiKey?: string;
  now?: Date;
  timeoutMs?: number;
}

export interface SyncProviderResult {
  provider: string;
  ok: boolean;
  total_models?: number;
  free_models?: number;
  error?: string;
  status?: number;
  missing_key?: boolean;
}

export async function syncProvider(
  db: DatabaseSync,
  provider: Provider,
  options: SyncProviderOptions = {},
): Promise<SyncProviderResult> {
  try {
    const models = await fetchProviderModels({
      provider,
      apiKey: options.apiKey,
      timeoutMs: options.timeoutMs,
    });
    const freeModels = models.filter((model) => isFreeModel(model, provider.free_rule));
    const syncedAt = (options.now ?? new Date()).toISOString();
    upsertModels(db, provider.id, freeModels, syncedAt);

    return {
      provider: provider.id,
      ok: true,
      total_models: models.length,
      free_models: freeModels.length,
    };
  } catch (error) {
    if (error instanceof ProviderHttpError) {
      return {
        provider: provider.id,
        ok: false,
        status: error.status,
        error: error.message,
        missing_key: !options.apiKey && (error.status === 401 || error.status === 403),
      };
    }
    return {
      provider: provider.id,
      ok: false,
      error: errorMessage(error),
    };
  }
}
