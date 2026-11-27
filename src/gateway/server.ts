import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { type ServerType, serve } from "@hono/node-server";
import { Hono } from "hono";
import type { Config } from "../config/schema";
import type { Provider } from "../registry/schema";
import { routeChatCompletion } from "../router/fallback";
import { isCoolingDown } from "../store/cooldowns";
import { listModels } from "../store/models";
import { recordUsage } from "../store/usage";
import { errorMessage } from "../util/errors";
import { logRequest } from "../util/logger";
import { VERSION } from "../version";
import { gatewayAuth } from "./auth";
import { openAiError } from "./errors";
import { isModelEnabled, resolveModel } from "./resolve";

export interface GatewayContext {
  config: Config;
  providers: Provider[];
  db: DatabaseSync;
  providerKeys: Map<string, string>;
}

export interface StartGatewayOptions extends GatewayContext {
  port: number;
  hostname: string;
  onListening?: (info: AddressInfo) => void;
}

export function createGatewayApp(context: GatewayContext): Hono {
  const app = new Hono();
  const invalidProviderKeys = new Map<string, string>();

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

    const activeIds = new Set(data.map((model) => model.id));
    if (context.config.default_model && activeIds.has(context.config.default_model)) {
      data.push({
        id: "free/default",
        object: "model",
        created: 0,
        owned_by: "freerouter",
        context_length: null,
        supports_tools: false,
      });
    }

    const hasAvailableCandidate = (candidates: string[]) =>
      candidates.some((candidate) => {
        const slash = candidate.indexOf("/");
        return (
          slash > 0 &&
          activeIds.has(candidate) &&
          !isCoolingDown(context.db, candidate.slice(0, slash), candidate.slice(slash + 1))
        );
      });

    if (hasAvailableCandidate(context.config.chain)) {
      data.push({
        id: "free/auto",
        object: "model",
        created: 0,
        owned_by: "freerouter",
        context_length: null,
        supports_tools: false,
      });
    }

    for (const [name, candidates] of Object.entries(context.config.routes)) {
      if (hasAvailableCandidate(candidates)) {
        data.push({
          id: `freerouter/${name}`,
          object: "model",
          created: 0,
          owned_by: "freerouter",
          context_length: null,
          supports_tools: false,
        });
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
    try {
      const resolved = resolveModel(context.db, context.providers, context.config, requested);
      if (!resolved.ok) return openAiError(c, 404, resolved.code, resolved.message);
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
        onAttempt: (attempt) =>
          recordUsage(context.db, {
            provider: attempt.provider,
            modelId: attempt.modelId,
            status: attempt.status,
            latencyMs: attempt.latencyMs,
          }),
      });

      if (!result.ok) {
        void logRequest({
          requestId,
          method: "POST",
          path: "/v1/chat/completions",
          model: requested,
          status: result.status,
          latency_ms: Date.now() - startedAt,
        });
        return openAiError(c, result.status, result.code, result.message, "api_error", {
          tried: result.tried,
        });
      }
      const { response, model: answeredModel } = result.value;
      const slash = answeredModel.indexOf("/");
      void logRequest({
        requestId,
        method: "POST",
        path: "/v1/chat/completions",
        model: answeredModel,
        provider: answeredModel.slice(0, slash),
        status: response.status,
        latency_ms: Date.now() - startedAt,
      });
      return new Response(response.body, {
        status: response.status,
        headers: relayHeaders(response, answeredModel, stream, response.ok),
      });
    } catch (error) {
      if (c.req.raw.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      const timeout = error instanceof Error && error.name === "UpstreamTimeoutError";
      void logRequest({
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
