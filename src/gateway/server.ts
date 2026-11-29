import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { type ServerType, serve } from "@hono/node-server";
import { Hono } from "hono";
import type { Config } from "../config/schema";
import type { Provider } from "../registry/schema";
import { routeChatCompletion } from "../router/fallback";
import { StrategyRuntimeState } from "../router/strategy";
import { listModels } from "../store/models";
import { recordUsage, type UsageEntry } from "../store/usage";
import { errorMessage } from "../util/errors";
import { logRequest, type RequestLog } from "../util/logger";
import { VERSION } from "../version";
import { gatewayAuth } from "./auth";
import { openAiError } from "./errors";
import { isModelEnabled, prepareRoute } from "./resolve";
import {
  estimateRequestPromptChars,
  estimateTokensFromChars,
  extractResponseUsage,
  relaySseUsageStream,
} from "./usage-stream";

export interface GatewayContext {
  config: Config;
  providers: Provider[];
  db: DatabaseSync;
  providerKeys: Map<string, string>;
  strategyState?: StrategyRuntimeState;
  rng?: () => number;
}

export interface StartGatewayOptions extends GatewayContext {
  port: number;
  hostname: string;
  onListening?: (info: AddressInfo) => void;
}

export function createGatewayApp(context: GatewayContext): Hono {
  const app = new Hono();
  const invalidProviderKeys = new Map<string, string>();
  const strategyState = context.strategyState ?? new StrategyRuntimeState();

  app.get("/health", (c) => c.json({ status: "ok", version: VERSION }));

  app.use("/v1/*", gatewayAuth(context.config.gateway_token));

  app.get("/v1/models", (c) => {
    const rows = listModels(context.db).filter((row) =>
      isModelEnabled(context.config, `${row.provider}/${row.model_id}`),
    );
    const data = rows.map((row) => ({
      id: `${row.provider}/${row.model_id}`,
      object: "model",
      created: 0,
      owned_by: row.provider,
      context_length: row.context_length,
      supports_tools: row.supports_tools === 1,
    }));

    const aliasEntry = (id: string): (typeof data)[number] | undefined => {
      const plan = prepareRoute(context.db, context.providers, context.config, id);
      if (!plan.ok) return undefined;
      const target = plan.value.candidates[0];
      if (!target) return undefined;
      return {
        id,
        object: "model",
        created: 0,
        owned_by: "freerouter",
        context_length: target.model.context_length,
        supports_tools: target.model.supports_tools === 1,
      };
    };

    const autoAlias = aliasEntry("free/auto");
    if (autoAlias) {
      data.push(autoAlias);
    }

    for (const [name, candidates] of Object.entries(context.config.routes)) {
      if (candidates.length === 0) continue;
      const alias = aliasEntry(`freerouter/${name}`);
      if (alias) {
        data.push(alias);
      }
    }

    return c.json({ object: "list", data });
  });

  app.post("/v1/chat/completions", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return openAiError(c, 400, "invalid_request", "Request body must be valid JSON.");
    }

    if (!isRecord(body)) {
      return openAiError(c, 400, "invalid_request", "Request body must be a JSON object.");
    }

    const requested = body.model;
    if (typeof requested !== "string" || requested.length === 0) {
      return openAiError(c, 400, "invalid_request", "Request body must include a model.");
    }

    const startedAt = Date.now();
    const requestId = randomUUID();
    const stream = body.stream === true;
    const promptChars = estimateRequestPromptChars(body);
    try {
      const result = await routeChatCompletion({
        db: context.db,
        providers: context.providers,
        config: context.config,
        providerKeys: context.providerKeys,
        requested,
        body,
        clientHeaders: c.req.raw.headers,
        signal: c.req.raw.signal,
        invalidProviderKeys,
        strategyState,
        rng: context.rng,
        onAttempt: (attempt) =>
          recordUsageSafe(context.db, {
            provider: attempt.provider,
            modelId: attempt.modelId,
            requestedModel: attempt.requestedModel,
            status: attempt.status,
            latencyMs: attempt.latencyMs,
            ttfbMs: attempt.ttfbMs,
            streamed: attempt.streamed,
          }),
      });

      if (!result.ok) {
        logRequestSafe({
          requestId,
          method: "POST",
          path: "/v1/chat/completions",
          model: requested,
          status: result.status,
          latency_ms: Date.now() - startedAt,
        });
        return openAiError(
          c,
          result.status,
          result.code,
          result.message,
          "api_error",
          result.tried ? { tried: result.tried } : undefined,
        );
      }
      const {
        response,
        model: answeredModel,
        stripInjectedUsageChunk,
        startedAt: attemptStartedAt,
        ttfbMs: headersTtfbMs,
      } = result.value;
      const slash = answeredModel.indexOf("/");
      const providerId = answeredModel.slice(0, slash);
      const modelId = answeredModel.slice(slash + 1);
      logRequestSafe({
        requestId,
        method: "POST",
        path: "/v1/chat/completions",
        model: answeredModel,
        provider: providerId,
        status: response.status,
        latency_ms: Date.now() - startedAt,
      });

      if (!response.ok) {
        return new Response(response.body, {
          status: response.status,
          headers: relayHeaders(response, answeredModel, stream, false),
        });
      }

      if (stream) {
        if (!response.body) {
          recordUsageSafe(context.db, {
            provider: providerId,
            modelId,
            requestedModel: requested,
            status: response.status,
            latencyMs: Date.now() - attemptStartedAt,
            ttfbMs: headersTtfbMs,
            tokensIn: estimateTokensFromChars(promptChars),
            tokensOut: 0,
            estimated: true,
            streamed: true,
          });
          return new Response(null, {
            status: response.status,
            headers: relayHeaders(response, answeredModel, true, true),
          });
        }

        let ttfbMs = headersTtfbMs;
        const relayedBody = relaySseUsageStream(response.body, {
          promptChars,
          stripInjectedUsageChunk,
          signal: c.req.raw.signal,
          onFirstByte: () => {
            ttfbMs = Date.now() - attemptStartedAt;
          },
          onComplete: (summary) => {
            recordUsageSafe(context.db, {
              provider: providerId,
              modelId,
              requestedModel: requested,
              status: summary.aborted ? "aborted" : response.status,
              latencyMs: Date.now() - attemptStartedAt,
              ttfbMs,
              tokensIn: summary.tokensIn,
              tokensOut: summary.tokensOut,
              estimated: summary.estimated,
              streamed: true,
            });
          },
        });
        return new Response(relayedBody, {
          status: response.status,
          headers: relayHeaders(response, answeredModel, true, true),
        });
      }

      let rawText: string;
      try {
        rawText = await response.text();
      } catch (error) {
        if (c.req.raw.signal.aborted) {
          recordUsageSafe(context.db, {
            provider: providerId,
            modelId,
            requestedModel: requested,
            status: "aborted",
            latencyMs: Date.now() - attemptStartedAt,
            ttfbMs: headersTtfbMs,
            tokensIn: estimateTokensFromChars(promptChars),
            tokensOut: 0,
            estimated: true,
            streamed: false,
          });
        }
        throw error;
      }
      const usage = extractResponseUsage(rawText, promptChars);
      recordUsageSafe(context.db, {
        provider: providerId,
        modelId,
        requestedModel: requested,
        status: response.status,
        latencyMs: Date.now() - attemptStartedAt,
        ttfbMs: headersTtfbMs,
        tokensIn: usage.tokensIn,
        tokensOut: usage.tokensOut,
        estimated: usage.estimated,
        streamed: false,
      });
      return new Response(rawText, {
        status: response.status,
        headers: relayHeaders(response, answeredModel, false, true),
      });
    } catch (error) {
      if (c.req.raw.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      const timeout = error instanceof Error && error.name === "UpstreamTimeoutError";
      logRequestSafe({
        requestId,
        method: "POST",
        path: "/v1/chat/completions",
        model: requested,
        status: timeout ? 504 : 502,
        latency_ms: Date.now() - startedAt,
      });
      return openAiError(
        c,
        timeout ? 504 : 502,
        timeout ? "upstream_timeout" : "upstream_error",
        `Upstream request failed: ${errorMessage(error)}`,
        timeout ? "timeout_error" : "api_error",
      );
    }
  });

  app.onError((error, c) => {
    console.error(`gateway error: ${errorMessage(error)}`);
    return openAiError(c, 500, "internal_error", "Internal gateway error.", "api_error");
  });

  return app;
}

export function startGateway(options: StartGatewayOptions): ServerType {
  const app = createGatewayApp(options);
  return serve(
    {
      fetch: app.fetch,
      port: options.port,
      hostname: options.hostname,
    },
    options.onListening,
  );
}

function relayHeaders(upstream: Response, model: string, stream: boolean, ok: boolean): Headers {
  const headers = new Headers();
  headers.set(
    "content-type",
    upstream.headers.get("content-type") ?? (stream ? "text/event-stream" : "application/json"),
  );
  if (stream && ok) {
    headers.set("cache-control", "no-cache");
  }
  if (ok) {
    headers.set("x-freerouter-model", model);
  }
  const retryAfter = upstream.headers.get("retry-after");
  if (retryAfter) {
    headers.set("retry-after", retryAfter);
  }
  return headers;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function logRequestSafe(entry: RequestLog): void {
  void logRequest(entry).catch((error) => {
    console.error(`warning: could not write request log: ${errorMessage(error)}`);
  });
}

function recordUsageSafe(db: DatabaseSync, entry: UsageEntry): void {
  try {
    recordUsage(db, entry);
  } catch (error) {
    console.error(`warning: could not record usage: ${errorMessage(error)}`);
  }
}
