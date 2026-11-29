import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncCommand } from "../../src/cli/commands/sync";
import { writeConfig } from "../../src/config/load";
import { createDefaultConfig } from "../../src/config/schema";
import { writeUserProvider } from "../../src/registry/user-providers";
import { openDatabase } from "../../src/store/db";
import { listModels } from "../../src/store/models";
import { type MockServer, startMockServer } from "../mock-upstream";

let home: string;
let server: MockServer | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-sync-cmd-"));
  process.env.FREEROUTER_HOME = home;
  process.env.FREEROUTER_KEY_STORE = "file";
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.FREEROUTER_HOME;
  delete process.env.FREEROUTER_KEY_STORE;
  delete process.env.SYNC_TEST_ALPHA_KEY;
  delete process.env.SYNC_TEST_BETA_KEY;
  if (server) {
    await server.close();
    server = undefined;
  }
  await rm(home, { recursive: true, force: true });
});

async function captureLogs(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((message?: unknown) => {
    lines.push(String(message));
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await run();
  return lines;
}

describe("sync command", () => {
  it("skips disabled and keyless providers by default and syncs configured ones", async () => {
    server = await startMockServer((req, res) => {
      const auth = req.headers.authorization;
      if (req.url === "/alpha/models" && auth === "Bearer sk-alpha") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "alpha-1:free" }] }));
        return;
      }
      if (req.url === "/local/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "local-1:free" }] }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });

    await writeConfig({
      ...createDefaultConfig(),
      disabled_providers: [
        "agnes",
        "apinex",
        "bazaarlink",
        "blaze",
        "electronhub",
        "gemini",
        "groq",
        "inferbase",
        "mistral",
        "nvidia",
        "openrouter",
        "unorouter",
        "zai",
        "gamma",
      ],
    });

    await writeUserProvider({
      id: "alpha",
      name: "Alpha",
      base_url: `${server.url}/alpha`,
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
      key_env: "SYNC_TEST_ALPHA_KEY",
    });
    await writeUserProvider({
      id: "beta",
      name: "Beta (no key)",
      base_url: `${server.url}/beta`,
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
      key_env: "SYNC_TEST_BETA_KEY",
    });
    await writeUserProvider({
      id: "gamma",
      name: "Gamma (disabled)",
      base_url: `${server.url}/gamma`,
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });
    await writeUserProvider({
      id: "localmock",
      name: "Local (no key_env)",
      base_url: `${server.url}/local`,
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });

    process.env.SYNC_TEST_ALPHA_KEY = "sk-alpha";

    const lines = await captureLogs(() => syncCommand().parseAsync(["node", "sync", "--json"]));
    const payload = JSON.parse(lines.join("\n")) as {
      results: Array<{ provider: string; ok: boolean; free_models: number }>;
      skipped: Array<{ provider: string; reason: string }>;
    };

    expect(payload.results.map((r) => r.provider)).toEqual(["alpha", "localmock"]);
    expect(payload.results.every((r) => r.ok && r.free_models === 1)).toBe(true);
    expect(payload.skipped).toContainEqual({ provider: "beta", reason: "no_key" });
    expect(payload.skipped).toContainEqual({ provider: "gamma", reason: "disabled" });
    expect(server.requests.map((r) => r.url)).toEqual(["/alpha/models", "/local/models"]);

    const db = openDatabase();
    const cached = listModels(db).map((row) => `${row.provider}/${row.model_id}`);
    db.close();
    expect(cached).toEqual(["alpha/alpha-1:free", "localmock/local-1:free"]);
  });

  it("exits cleanly with guidance when no providers are configured or enabled", async () => {
    await writeConfig(createDefaultConfig());

    const lines = await captureLogs(() => syncCommand().parseAsync(["node", "sync"]));
    const output = lines.join("\n");

    expect(output).toContain("groq: skipped (no key)");
    expect(output).not.toContain("Syncing...");
    expect(output).toContain("No configured providers to sync.");
  });

  it("syncs disabled and keyless providers when --all or an explicit provider is given", async () => {
    server = await startMockServer((req, res) => {
      if (req.url === "/gamma/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "gamma-1:free" }] }));
        return;
      }
      res.writeHead(401);
      res.end();
    });

    await writeConfig({
      ...createDefaultConfig(),
      disabled_providers: ["gamma"],
    });
    await writeUserProvider({
      id: "gamma",
      name: "Gamma",
      base_url: `${server.url}/gamma`,
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });

    const lines = await captureLogs(() => syncCommand().parseAsync(["node", "sync", "gamma"]));
    expect(lines).toEqual(["Syncing...", "gamma: 1 free / 1 models"]);
  });
});
