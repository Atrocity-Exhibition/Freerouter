import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Provider } from "../../src/registry/schema";
import { openDatabase } from "../../src/store/db";
import { listModels } from "../../src/store/models";
import { syncProvider } from "../../src/sync/sync-provider";
import fixture from "../fixtures/models-unorouter.json";
import { type MockServer, startMockServer } from "../mock-upstream";

let home: string;
let db: DatabaseSync;
let server: MockServer | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-sync-"));
  db = openDatabase(join(home, "cache.db"));
});

afterEach(async () => {
  db.close();
  await server?.close();
  server = undefined;
  await rm(home, { recursive: true, force: true });
});

function providerFor(baseUrl: string): Provider {
  return {
    id: "mock",
    name: "Mock",
    base_url: `${baseUrl}/v1`,
    api_style: "openai",
    auth: { type: "bearer" },
    models_endpoint: "/models",
    free_rule: { type: "suffix", value: ":free" },
    key_env: "MOCK_KEY",
  };
}

describe("syncProvider", () => {
  it("caches only free models and records metadata", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(fixture));
    });

    const result = await syncProvider(db, providerFor(server.url), { apiKey: "test-key" });

    expect(result).toMatchObject({ ok: true, total_models: 3, free_models: 2 });
    const rows = listModels(db);
    expect(rows.map((row) => row.model_id)).toEqual(["model-a:free", "model-b:free"]);
    expect(rows[0]?.context_length).toBe(128000);
    expect(rows[0]?.supports_tools).toBe(1);
    expect(server.requests[0]?.headers.authorization).toBe("Bearer test-key");
  });

  it("marks models missing from a later sync inactive instead of deleting them", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(fixture));
    });
    await syncProvider(db, providerFor(server.url), { apiKey: "test-key" });
    await server.close();
    server = undefined;

    const smaller = { data: [fixture.data[0]] };
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(smaller));
    });
    await syncProvider(db, providerFor(server.url), { apiKey: "test-key" });

    expect(listModels(db).map((row) => row.model_id)).toEqual(["model-a:free"]);
    const row = db
      .prepare("SELECT active FROM models WHERE provider = ? AND model_id = ?")
      .get("mock", "model-b:free") as { active: number } | undefined;
    expect(row?.active).toBe(0);
  });

  it("reports a 429 without throwing", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(429, { "retry-after": "30" });
      res.end();
    });

    const result = await syncProvider(db, providerFor(server.url), { apiKey: "test-key" });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(429);
  });

  it("flags a missing key on 401 when no key was supplied", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(401);
      res.end();
    });

    const result = await syncProvider(db, providerFor(server.url));
    expect(result.ok).toBe(false);
    expect(result.status).toBe(401);
    expect(result.missing_key).toBe(true);
  });
});
