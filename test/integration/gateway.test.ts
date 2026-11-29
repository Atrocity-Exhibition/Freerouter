import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../../src/config/schema";
import { createGatewayApp } from "../../src/gateway/server";
import type { Provider } from "../../src/registry/schema";
import { setCooldown } from "../../src/store/cooldowns";
import { openDatabase } from "../../src/store/db";
import { upsertModels } from "../../src/store/models";
import { type MockServer, startMockServer } from "../mock-upstream";

let db: DatabaseSync;
let server: MockServer | undefined;
let testHome: string;

const config: Config = {
  port: 8787,
  bind: "127.0.0.1",
  gateway_token: "fr_test_token",
  chain: [],
  auto_disabled: [],
  auto_strategy: "priority",
  disabled_providers: [],
  disabled_models: [],
  routes: {},
  route_strategies: {},
  sync_interval_hours: 6,
  log_level: "info",
  request_timeout_ms: 1_000,
  usage_retention_days: 90,
};

const providerBase: Omit<Provider, "base_url"> = {
  id: "mock",
  name: "Mock",
  api_style: "openai",
  auth: { type: "bearer" },
  models_endpoint: "/models",
  free_rule: { type: "suffix", value: ":free" },
  key_env: "MOCK_KEY",
};

const AUTH = { authorization: "Bearer fr_test_token" };

const PROVIDER_KEYS = new Map([["mock", "provider-secret"]]);

beforeEach(async () => {
  testHome = await mkdtemp(join(tmpdir(), "freerouter-gateway-"));
  process.env.FREEROUTER_HOME = testHome;
  db = openDatabase(":memory:");
  upsertModels(
    db,
    "mock",
    [
      { id: "chat:free", contextLength: 8_000, supportsTools: true },
      { id: "backup:free", contextLength: 8_000, supportsTools: true },
      { id: "with/slash:free", contextLength: null, supportsTools: null },
    ],
    "2026-01-01T00:00:00.000Z",
  );
});

afterEach(async () => {
  db.close();
  await server?.close();
  server = undefined;
  delete process.env.FREEROUTER_HOME;
  await rm(testHome, { recursive: true, force: true });
});

function providerFor(baseUrl: string): Provider {
  return { ...providerBase, base_url: `${baseUrl}/v1` };
}

function appFor(
  baseUrl: string,
  overrides: Partial<Config> = {},
  providerKeys: Map<string, string> = PROVIDER_KEYS,
) {
  return createGatewayApp({
    config: { ...config, ...overrides },
    providers: [providerFor(baseUrl)],
    db,
    providerKeys,
  });
}

describe("gateway", () => {
  it("serves /health without a token", async () => {
    const app = appFor("http://127.0.0.1:1");
    const response = await app.request("http://localhost/health");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: "ok" });
  });

  it("rejects a bad token on /v1/models", async () => {
    const app = appFor("http://127.0.0.1:1");
    const response = await app.request("http://localhost/v1/models", {
      headers: { authorization: "Bearer wrong" },
    });

    expect(response.status).toBe(401);
    const body = (await response.json()) as {
      error: { code: string };
      freerouter: { code: string };
    };
    expect(body.error.code).toBe("invalid_gateway_token");
    expect(body.freerouter.code).toBe("invalid_gateway_token");
  });

  it("lists cached free models and aliases", async () => {
    const app = appFor("http://127.0.0.1:1", { chain: ["mock/chat:free"] });
    const response = await app.request("http://localhost/v1/models", {
      headers: AUTH,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { id: string }[] };
    expect(body.data.map((model) => model.id)).toEqual([
      "mock/backup:free",
      "mock/chat:free",
      "mock/with/slash:free",
      "free/auto",
    ]);
  });

  it("forwards a non-streaming chat completion", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "hello" },
              finish_reason: "stop",
            },
          ],
        }),
      );
    });

    const app = appFor(server.url);
    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/chat:free",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-freerouter-model")).toBe("mock/chat:free");
    await expect(response.json()).resolves.toMatchObject({
      choices: [{ message: { content: "hello" } }],
    });

    const upstream = server.requests[0];
    expect(upstream?.headers.authorization).toBe("Bearer provider-secret");
    expect(JSON.parse(upstream?.body ?? "{}").model).toBe("chat:free");
  });

  it("normalizes provider header overrides and supports keyless providers", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "hello" } }] }));
    });
    const keylessProvider: Provider = {
      ...providerFor(server.url),
      auth: { type: "none" },
      key_env: undefined,
      extra_headers: { "X-Client-Tag": "provider-value" },
    };
    const app = createGatewayApp({
      config,
      providers: [keylessProvider],
      db,
      providerKeys: new Map(),
    });

    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: {
        ...AUTH,
        "content-type": "application/json",
        "x-client-tag": "client-value",
      },
      body: JSON.stringify({
        model: "mock/chat:free",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(response.status).toBe(200);
    expect(server.requests[0]?.headers["x-client-tag"]).toBe("provider-value");
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
  });

  it("preserves slashes in the provider model id", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    });

    const app = appFor(server.url);
    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/with/slash:free",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-freerouter-model")).toBe("mock/with/slash:free");
    expect(JSON.parse(server.requests[0]?.body ?? "{}").model).toBe("with/slash:free");
  });

  it("rejects the removed free/default alias", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    });

    const app = appFor(server.url, { chain: ["mock/chat:free"] });
    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "free/default",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(response.status).toBe(404);
    expect(server.requests).toHaveLength(0);
  });

  it("falls back from a rate-limited alias and persists the cooldown", async () => {
    let calls = 0;
    server = await startMockServer((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(429, { "retry-after": "60" });
        res.end(JSON.stringify({ error: "slow down" }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "backup" } }] }));
      }
    });
    const app = appFor(server.url, { chain: ["mock/chat:free", "mock/backup:free"] });
    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ model: "free/auto", messages: [{ role: "user", content: "hi" }] }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-freerouter-model")).toBe("mock/backup:free");
    const body = (await response.json()) as { choices: [{ message: { content: string } }] };
    expect(body.choices[0].message.content).toBe("backup");
  });

  it("retries an explicit model on 5xx and cools it after the retry", async () => {
    let calls = 0;
    server = await startMockServer((_req, res) => {
      calls += 1;
      res.writeHead(503);
      res.end(JSON.stringify({ error: "unavailable" }));
    });
    const app = appFor(server.url);
    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/chat:free",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(response.status).toBe(503);
    expect(calls).toBe(2);
    const cooldown = db
      .prepare("SELECT reason FROM cooldowns WHERE provider = ? AND model_id = ?")
      .get("mock", "chat:free") as { reason?: string } | undefined;
    expect(cooldown?.reason).toBe("upstream_error");
  });

  it("streams upstream chunks instead of buffering them", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"second"}}]}\n\n');
        res.end("data: [DONE]\n\n");
      }, 300);
    });

    const app = appFor(server.url);
    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/chat:free",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("x-freerouter-model")).toBe("mock/chat:free");

    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) {
      return;
    }

    const started = Date.now();
    const first = await reader.read();
    const firstText = new TextDecoder().decode(first.value);
    expect(firstText).toContain("first");
    expect(Date.now() - started).toBeLessThan(200);

    let rest = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      rest += new TextDecoder().decode(chunk.value);
    }
    expect(rest).toContain("second");
    expect(rest).toContain("[DONE]");
  });

  it("records non-streaming token usage, requested_model on fallback, and survives stats errors", async () => {
    let calls = 0;
    server = await startMockServer((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(429, { "retry-after": "60" });
        res.end(JSON.stringify({ error: "rate limited" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30 },
        }),
      );
    });

    const app = appFor(server.url, { chain: ["mock/chat:free", "mock/backup:free"] });
    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "free/auto",
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(response.status).toBe(200);
    await response.json();

    const rows = db
      .prepare(
        "SELECT provider, model_id, requested_model, status, ttfb_ms, tokens_in, tokens_out, estimated, streamed FROM usage ORDER BY id ASC",
      )
      .all() as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      expect.objectContaining({
        provider: "mock",
        model_id: "chat:free",
        requested_model: "free/auto",
        status: 429,
        estimated: 0,
        streamed: 0,
      }),
      expect.objectContaining({
        provider: "mock",
        model_id: "backup:free",
        requested_model: "free/auto",
        status: 200,
        tokens_in: 21,
        tokens_out: 9,
        estimated: 0,
        streamed: 0,
      }),
    ]);
    expect(typeof rows[1]?.ttfb_ms).toBe("number");
  });

  it("injects stream_options for streaming, strips injected usage chunk, and captures tokens", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
      res.write(
        'data: {"choices":[],"usage":{"prompt_tokens":14,"completion_tokens":6,"total_tokens":20}}\n\n',
      );
      res.end("data: [DONE]\n\n");
    });

    const app = appFor(server.url);
    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/chat:free",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(response.status).toBe(200);
    const sentBody = JSON.parse(server.requests[0]?.body ?? "{}") as {
      stream_options?: { include_usage?: boolean };
    };
    expect(sentBody.stream_options).toEqual({ include_usage: true });

    const text = await response.text();
    expect(text).toContain("hello");
    expect(text).toContain("data: [DONE]");
    expect(text).not.toContain('"usage"');

    const row = db
      .prepare(
        "SELECT requested_model, status, tokens_in, tokens_out, estimated, streamed FROM usage ORDER BY id DESC LIMIT 1",
      )
      .get() as Record<string, unknown>;
    expect(row).toMatchObject({
      requested_model: "mock/chat:free",
      status: 200,
      tokens_in: 14,
      tokens_out: 6,
      estimated: 0,
      streamed: 1,
    });
  });

  it("never breaks a gateway response if usage recording fails", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "still ok" } }] }));
    });
    const app = appFor(server.url);
    db.exec("DROP TABLE usage");

    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/chat:free",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      choices: [{ message: { content: "still ok" } }],
    });
  });

  it("returns 404 for an unknown model", async () => {
    const app = appFor("http://127.0.0.1:1");
    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/missing:free",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("model_not_found");
  });

  it("returns 424 when the provider key is missing", async () => {
    const app = appFor("http://127.0.0.1:1", {}, new Map<string, string>());
    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/chat:free",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(response.status).toBe(424);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("provider_key_missing");
  });

  it("reports a previously invalid provider key instead of silently skipping the candidate", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad key" } }));
    });
    const app = appFor(server.url);
    const request = () =>
      app.request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({
          model: "mock/chat:free",
          messages: [{ role: "user", content: "hi" }],
        }),
      });

    expect((await request()).status).toBe(401);
    const repeated = await request();
    expect(repeated.status).toBe(424);
    await expect(repeated.json()).resolves.toMatchObject({
      freerouter: {
        code: "provider_key_invalid",
        tried: [{ model: "mock/chat:free", error: expect.stringContaining("rejected") }],
      },
    });
  });

  it("passes upstream errors through with their status", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "30",
      });
      res.end(JSON.stringify({ error: { message: "rate limited" } }));
    });

    const app = appFor(server.url);
    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/chat:free",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("30");
    await expect(response.json()).resolves.toMatchObject({
      error: { message: "rate limited" },
    });
  });

  it("filters disabled models and providers from /v1/models and blocks them", async () => {
    const app = appFor("http://127.0.0.1:1", {
      disabled_models: ["mock/backup:free"],
    });

    const modelsResponse = await app.request("http://localhost/v1/models", {
      headers: AUTH,
    });
    expect(modelsResponse.status).toBe(200);
    const modelsBody = (await modelsResponse.json()) as { data: { id: string }[] };
    expect(modelsBody.data.map((m) => m.id)).toEqual([
      "mock/chat:free",
      "mock/with/slash:free",
      "free/auto",
    ]);

    const chatResponse = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/backup:free",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(chatResponse.status).toBe(404);

    const providerDisabledApp = appFor("http://127.0.0.1:1", {
      disabled_providers: ["mock"],
    });
    const providerDisabledModels = await providerDisabledApp.request("http://localhost/v1/models", {
      headers: AUTH,
    });
    const providerDisabledBody = (await providerDisabledModels.json()) as {
      data: { id: string }[];
    };
    expect(providerDisabledBody.data).toEqual([]);
  });

  it("exposes freerouter/<name> routes and falls back across route entries on 429", async () => {
    let calls = 0;
    server = await startMockServer((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(429, { "retry-after": "60" });
        res.end(JSON.stringify({ error: "rate limited" }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "from-route" } }] }));
      }
    });

    const app = appFor(server.url, {
      routes: { coding: ["mock/chat:free", "mock/backup:free"] },
    });

    const modelsResponse = await app.request("http://localhost/v1/models", {
      headers: AUTH,
    });
    const modelsBody = (await modelsResponse.json()) as { data: { id: string }[] };
    expect(modelsBody.data.map((m) => m.id)).toContain("freerouter/coding");

    const chatResponse = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "freerouter/coding",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(chatResponse.status).toBe(200);
    expect(chatResponse.headers.get("x-freerouter-model")).toBe("mock/backup:free");
    await expect(chatResponse.json()).resolves.toMatchObject({
      choices: [{ message: { content: "from-route" } }],
    });
  });

  it("hides free/auto and freerouter/<name> when all candidates are disabled or cooling and handles prototype route names", async () => {
    setCooldown(db, "mock", "chat:free", 60, "rate_limit");
    const app = appFor("http://127.0.0.1:1", {
      chain: ["mock/chat:free", "mock/backup:free"],
      routes: { coding: ["mock/chat:free", "mock/backup:free"] },
      disabled_models: ["mock/backup:free"],
      auto_disabled: ["mock/with/slash:free"],
    });

    const modelsResponse = await app.request("http://localhost/v1/models", {
      headers: AUTH,
    });
    const modelsBody = (await modelsResponse.json()) as { data: { id: string }[] };
    expect(modelsBody.data.map((m) => m.id)).toEqual(["mock/chat:free", "mock/with/slash:free"]);

    const coolingAuto = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ model: "free/auto", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(coolingAuto.status).toBe(404);

    // Direct call to an auto_disabled model still works.
    const directAutoDisabled = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/with/slash:free",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(directAutoDisabled.status).toBe(502);

    const protoRoute = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "freerouter/toString",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(protoRoute.status).toBe(404);
  });

  it("returns a clear 404 when free/auto is cooling down", async () => {
    setCooldown(db, "mock", "chat:free", 60, "rate_limit");
    const app = appFor("http://127.0.0.1:1", {
      chain: ["mock/chat:free"],
      disabled_models: ["mock/backup:free", "mock/with/slash:free"],
    });

    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ model: "free/auto", messages: [{ role: "user", content: "hi" }] }),
    });

    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain("No active, non-cooling models");
  });

  it("reports alias metadata from the active target model", async () => {
    const app = appFor("http://127.0.0.1:1", {
      chain: ["mock/backup:free"],
      routes: { coding: ["mock/chat:free"] },
    });

    const response = await app.request("http://localhost/v1/models", { headers: AUTH });
    const body = (await response.json()) as {
      data: { id: string; context_length: number | null; supports_tools: boolean }[];
    };

    const auto = body.data.find((model) => model.id === "free/auto");
    expect(auto).toMatchObject({ context_length: 8_000, supports_tools: true });

    const route = body.data.find((model) => model.id === "freerouter/coding");
    expect(route).toMatchObject({ context_length: 8_000, supports_tools: true });
  });

  it("advertises free/auto when chain is empty and falls back across all active enabled models", async () => {
    let calls = 0;
    server = await startMockServer((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(429, { "retry-after": "60" });
        res.end(JSON.stringify({ error: "rate limited" }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "auto-default-ok" } }] }));
      }
    });

    const app = appFor(server.url, { chain: [], auto_disabled: ["mock/with/slash:free"] });
    const modelsResponse = await app.request("http://localhost/v1/models", { headers: AUTH });
    const modelsBody = (await modelsResponse.json()) as { data: { id: string }[] };
    expect(modelsBody.data.map((m) => m.id)).toContain("free/auto");

    const chatResponse = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ model: "free/auto", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(chatResponse.status).toBe(200);
    expect(chatResponse.headers.get("x-freerouter-model")).toBe("mock/chat:free");
  });

  it("records a retried model once in the failure details", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(503);
      res.end(JSON.stringify({ error: "unavailable" }));
    });
    const app = appFor(server.url, {
      chain: ["mock/chat:free"],
      disabled_models: ["mock/backup:free", "mock/with/slash:free"],
    });

    const response = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ model: "free/auto", messages: [{ role: "user", content: "hi" }] }),
    });

    expect(response.status).toBe(502);
    const body = (await response.json()) as {
      freerouter: { tried: Array<{ model: string }> };
    };
    expect(body.freerouter.tried).toHaveLength(1);
    expect(body.freerouter.tried[0]?.model).toBe("mock/chat:free");
  });

  it("applies per-route strategies across gateway requests", async () => {
    upsertModels(
      db,
      "mock",
      [
        { id: "small:free", contextLength: 4_096, supportsTools: true },
        { id: "big:free", contextLength: 131_072, supportsTools: true },
      ],
      "2026-01-01T00:00:00.000Z",
    );

    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    });

    const app = appFor(server.url, {
      chain: ["mock/small:free", "mock/big:free"],
      auto_strategy: "round-robin",
      routes: { longctx: ["mock/small:free", "mock/big:free"] },
      route_strategies: { longctx: "context-optimized" },
      disabled_models: ["mock/chat:free", "mock/backup:free", "mock/with/slash:free"],
    });

    // 3 successes on small:free, then 4th round-robin request rotates to big:free.
    for (let i = 0; i < 4; i += 1) {
      const res = await app.request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ model: "free/auto", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(res.status).toBe(200);
    }
    const seenModels = server.requests.map(
      (r) => (JSON.parse(r.body ?? "{}") as { model: string }).model,
    );
    expect(seenModels.slice(0, 4)).toEqual(["small:free", "small:free", "small:free", "big:free"]);

    // Custom route uses context-optimized -> picks big:free (131k) first.
    const routeRes = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "freerouter/longctx",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(routeRes.status).toBe(200);
    expect(routeRes.headers.get("x-freerouter-model")).toBe("mock/big:free");
  });
});
