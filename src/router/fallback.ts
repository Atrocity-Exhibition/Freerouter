import type { DatabaseSync } from "node:sqlite";
import type { Config } from "../config/schema";
import {
  type ForwardChatResult,
  forwardChatCompletion,
  UpstreamError,
  UpstreamTimeoutError,
} from "../gateway/chat";
import type { OpenAiErrorStatus } from "../gateway/errors";
import { getRouteCandidates, resolveModel } from "../gateway/resolve";
import type { Provider } from "../registry/schema";
import { isCoolingDown, parseRetryAfter, setCooldown } from "../store/cooldowns";
import { markModelInactive } from "../store/models";
import { errorMessage } from "../util/errors";

export interface RouteOptions {
  db: DatabaseSync;
  providers: Provider[];
  config: Config;
  providerKeys: Map<string, string>;
  requested: string;
  body: Record<string, unknown>;
  clientHeaders?: Headers;
  signal?: AbortSignal;
  invalidProviderKeys?: Map<string, string>;
  onAttempt?: (attempt: {
    provider: string;
    modelId: string;
    status: number;
    latencyMs: number;
  }) => void;
}

export type RouteResult =
  | { ok: true; value: ForwardChatResult }
  | {
      ok: false;
      status: OpenAiErrorStatus;
      code: string;
      message: string;
      response?: Response;
      tried: Array<{ model: string; status?: number; error: string }>;
    };

export async function routeChatCompletion(options: RouteOptions): Promise<RouteResult> {
  const candidates = candidateNames(options);
  const allowFallback =
    options.requested === "free/auto" ||
    options.requested === "free/default" ||
    options.requested.startsWith("freerouter/") ||
    options.config.fallback;
  const tried: Array<{ model: string; status?: number; error: string }> = [];
  const invalidProviders = new Set<string>();

  for (const name of candidates) {
    const resolved = resolveModel(options.db, options.providers, options.config, name);
    if (!resolved.ok) continue;
    const { provider, model } = resolved.value;
    const apiKey = options.providerKeys.get(provider.id);
    if (
      invalidProviders.has(provider.id) ||
      (apiKey !== undefined && options.invalidProviderKeys?.get(provider.id) === apiKey) ||
      isCoolingDown(options.db, provider.id, model.model_id)
    ) {
      continue;
    }
    if (!apiKey) {
      tried.push({ model: name, error: "provider key missing" });
      if (!allowFallback) {
        return {
          ok: false,
          status: 424,
          code: "provider_key_missing",
          message: `No key found for provider "${provider.id}".`,
          tried,
        };
      }
      continue;
    }

    const attempts = 2;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      let result: ForwardChatResult;
      const attemptStartedAt = Date.now();
      try {
        result = await forwardChatCompletion({
          provider,
          modelId: model.model_id,
          body: options.body,
          apiKey,
          timeoutMs: options.config.request_timeout_ms,
          clientHeaders: options.clientHeaders,
          signal: options.signal,
        });
      } catch (error) {
        if (options.signal?.aborted) throw error;
        const transient = error instanceof UpstreamTimeoutError || error instanceof UpstreamError;
        options.onAttempt?.({
          provider: provider.id,
          modelId: model.model_id,
          status: error instanceof UpstreamTimeoutError ? 504 : 502,
          latencyMs: Date.now() - attemptStartedAt,
        });
        tried.push({ model: name, error: errorMessage(error) });
        if (transient && attempt === 0) continue;
        if (error instanceof UpstreamTimeoutError || error instanceof UpstreamError) {
          setCooldown(options.db, provider.id, model.model_id, 30, "upstream_error");
        }
        if (!allowFallback) {
          return {
            ok: false,
            status: error instanceof UpstreamTimeoutError ? 504 : 502,
            code: error instanceof UpstreamTimeoutError ? "upstream_timeout" : "upstream_error",
            message: errorMessage(error),
            tried,
          };
        }
        break;
      }

      options.onAttempt?.({
        provider: provider.id,
        modelId: model.model_id,
        status: result.response.status,
        latencyMs: Date.now() - attemptStartedAt,
      });
      if (result.response.ok) {
        return { ok: true, value: result };
      }
      const status = result.response.status;
      tried.push({ model: name, status, error: `upstream returned ${status}` });
      if (status === 401 || status === 403) {
        invalidProviders.add(provider.id);
        options.invalidProviderKeys?.set(provider.id, apiKey);
        if (!allowFallback) return { ok: true, value: result };
        if (result.response.body) await result.response.body.cancel();
        break;
      }
      if (status === 429) {
        setCooldown(
          options.db,
          provider.id,
          model.model_id,
          parseRetryAfter(result.response.headers.get("retry-after")) ?? 60,
          "rate_limit",
        );
        if (!allowFallback) return { ok: true, value: result };
        if (result.response.body) await result.response.body.cancel();
        break;
      }
      if (status === 400 || status === 404) {
        markModelInactive(options.db, provider.id, model.model_id);
        if (!allowFallback) return { ok: true, value: result };
        if (result.response.body) await result.response.body.cancel();
        break;
      }
      if (status >= 500 && status <= 599 && attempt === 0) {
        if (result.response.body) await result.response.body.cancel();
        continue;
      }
      if (status >= 500 && status <= 599) {
        setCooldown(options.db, provider.id, model.model_id, 30, "upstream_error");
      }
      if (!allowFallback) return { ok: true, value: result };
      if (result.response.body) await result.response.body.cancel();
      break;
    }
  }

  return {
    ok: false,
    status: 502,
    code: "all_models_failed",
    message: "All candidate models failed.",
    tried,
  };
}

function candidateNames(options: RouteOptions): string[] {
  const routeCandidates = getRouteCandidates(options.config, options.requested);
  const names = routeCandidates
    ? routeCandidates
    : options.requested === "free/default" && options.config.default_model
      ? [options.config.default_model, ...options.config.chain]
      : options.config.fallback
        ? [options.requested, ...options.config.chain]
        : [options.requested];
  const unique = [...new Set(names)];
  return unique.filter((name) => {
    const resolved = resolveModel(options.db, options.providers, options.config, name);
    return (
      resolved.ok &&
      !isCoolingDown(options.db, resolved.value.provider.id, resolved.value.model.model_id)
    );
  });
}
