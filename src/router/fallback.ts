import type { DatabaseSync } from "node:sqlite";
import type { Config } from "../config/schema";
import {
  type ForwardChatResult,
  forwardChatCompletion,
  UpstreamError,
  UpstreamTimeoutError,
} from "../gateway/chat";
import type { OpenAiErrorStatus } from "../gateway/errors";
import { prepareRoute } from "../gateway/resolve";
import type { Provider } from "../registry/schema";
import { isCoolingDown, parseRetryAfter, setCooldown } from "../store/cooldowns";
import { markModelInactive } from "../store/models";
import { errorMessage } from "../util/errors";
import { orderCandidates, routeStrategyFor, type StrategyRuntimeState } from "./strategy";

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
  strategyState?: StrategyRuntimeState;
  rng?: () => number;
  onAttempt?: (attempt: {
    provider: string;
    modelId: string;
    requestedModel: string;
    status: number | "aborted";
    latencyMs: number;
    ttfbMs?: number;
    streamed: boolean;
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
      tried?: Array<{ model: string; status?: number; error: string }>;
    };

export async function routeChatCompletion(options: RouteOptions): Promise<RouteResult> {
  const plan = prepareRoute(options.db, options.providers, options.config, options.requested);
  if (!plan.ok) {
    return { ok: false, status: 404, code: plan.code, message: plan.message };
  }

  const { allowFallback, candidates, skipped } = plan.value;
  const ordered = allowFallback
    ? orderCandidates({
        strategy: routeStrategyFor(options.config, options.requested),
        routeKey: options.requested,
        candidates,
        db: options.db,
        runtime: options.strategyState,
        rng: options.rng,
      })
    : candidates;
  const tried: Array<{ model: string; status?: number; error: string }> = [...skipped];
  const invalidProviders = new Set<string>();

  if (ordered.length === 0) {
    return {
      ok: false,
      status: 502,
      code: "all_models_failed",
      message: "No candidate models are currently available.",
      tried,
    };
  }

  for (const candidate of ordered) {
    const { provider, model, canonical } = candidate;

    if (isCoolingDown(options.db, provider.id, model.model_id)) {
      tried.push({ model: canonical, error: "cooling down" });
      continue;
    }

    const apiKey =
      options.providerKeys.get(provider.id) ?? (provider.auth.type === "none" ? "" : undefined);
    if (
      invalidProviders.has(provider.id) ||
      (apiKey !== undefined && options.invalidProviderKeys?.get(provider.id) === apiKey)
    ) {
      tried.push({
        model: canonical,
        error: "provider key previously rejected; update the key and restart the gateway",
      });
      if (!allowFallback) {
        return {
          ok: false,
          status: 424,
          code: "provider_key_invalid",
          message: `The key for provider "${provider.id}" was rejected. Update it and restart the gateway.`,
          tried,
        };
      }
      continue;
    }
    if (apiKey === undefined) {
      tried.push({ model: canonical, error: "provider key missing" });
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
        if (options.signal?.aborted) {
          try {
            options.onAttempt?.({
              provider: provider.id,
              modelId: model.model_id,
              requestedModel: options.requested,
              status: "aborted",
              latencyMs: Date.now() - attemptStartedAt,
              streamed: options.body.stream === true,
            });
          } catch {
            // Stats failure must never break a request.
          }
          throw error;
        }
        const transient = error instanceof UpstreamTimeoutError || error instanceof UpstreamError;
        try {
          options.onAttempt?.({
            provider: provider.id,
            modelId: model.model_id,
            requestedModel: options.requested,
            status: error instanceof UpstreamTimeoutError ? 504 : 502,
            latencyMs: Date.now() - attemptStartedAt,
            streamed: options.body.stream === true,
          });
        } catch {
          // Stats failure must never break a request.
        }
        if (transient && attempt === 0) {
          continue;
        }
        tried.push({ model: canonical, error: errorMessage(error) });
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

      if (result.response.ok) {
        if (allowFallback) {
          options.strategyState?.recordSuccess(options.requested, candidate, ordered.length);
        }
        return { ok: true, value: result };
      }
      try {
        options.onAttempt?.({
          provider: provider.id,
          modelId: model.model_id,
          requestedModel: options.requested,
          status: result.response.status,
          latencyMs: Date.now() - attemptStartedAt,
          ttfbMs: result.ttfbMs,
          streamed: options.body.stream === true,
        });
      } catch {
        // Stats failure must never break a request.
      }
      const status = result.response.status;
      if (status >= 500 && status <= 599 && attempt === 0) {
        if (result.response.body) await result.response.body.cancel();
        continue;
      }
      tried.push({ model: canonical, status, error: `upstream returned ${status}` });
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
