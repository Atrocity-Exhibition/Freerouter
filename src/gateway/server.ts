import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { type ServerType, serve } from "@hono/node-server";
import { Hono } from "hono";
import type { Config } from "../config/schema";
import type { Provider } from "../registry/schema";
import { listModels } from "../store/models";
import { errorMessage } from "../util/errors";
import { VERSION } from "../version";
import { gatewayAuth } from "./auth";
import { forwardChatCompletion, UpstreamTimeoutError } from "./chat";
import { openAiError } from "./errors";
import { resolveModel } from "./resolve";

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

  app.get("/health", (c) => c.json({ status: "ok", version: VERSION }));

  app.use("/v1/*", gatewayAuth(context.config.gateway_token));

  app.get("/v1/models", (c) => {
    const rows = listModels(context.db);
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

    const auto = context.config.chain[0];
    if (auto && activeIds.has(auto)) {
      data.push({
        id: "free/auto",
        object: "model",
        created: 0,
        owned_by: "freerouter",
        context_length: null,
        supports_tools: false,
      });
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

    const resolved = resolveModel(context.db, context.providers, context.config, requested);
    if (!resolved.ok) {
      return openAiError(c, 404, resolved.code, resolved.message);
    }

    const { provider, model } = resolved.value;
    const apiKey = context.providerKeys.get(provider.id);
    if (!apiKey) {
      const hint = provider.key_env
        ? ` Set ${provider.key_env} or run \`freerouter key set ${provider.id}\`.`
        : ` Run \`freerouter key set ${provider.id}\`.`;
      return openAiError(
        c,
        424,
        "provider_key_missing",
        `No key found for provider "${provider.id}".${hint}`,
      );
    }

    const stream = body.stream === true;
    try {
      const { response, model: answeredModel } = await forwardChatCompletion({
        provider,
        modelId: model.model_id,
        body,
        apiKey,
        timeoutMs: context.config.request_timeout_ms,
        clientHeaders: c.req.raw.headers,
        signal: c.req.raw.signal,
      });

      return new Response(response.body, {
        status: response.status,
        headers: relayHeaders(response, answeredModel, stream, response.ok),
      });
    } catch (error) {
      if (error instanceof UpstreamTimeoutError) {
        return openAiError(
          c,
          504,
          "upstream_timeout",
          `Provider "${provider.id}" timed out.`,
          "timeout_error",
        );
      }
      if (c.req.raw.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      return openAiError(
        c,
        502,
        "upstream_error",
        `Provider "${provider.id}" request failed: ${errorMessage(error)}`,
        "api_error",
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
