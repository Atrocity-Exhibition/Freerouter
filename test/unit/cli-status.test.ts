import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelsCommand } from "../../src/cli/commands/models";
import { providersCommand } from "../../src/cli/commands/providers";
import { statusCommand } from "../../src/cli/commands/status";
import { writeConfig } from "../../src/config/load";
import { createDefaultConfig } from "../../src/config/schema";
import { writeUserProvider } from "../../src/registry/user-providers";
import { openDatabase } from "../../src/store/db";
import { upsertModels } from "../../src/store/models";
import { recordUsage } from "../../src/store/usage";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-cli-status-"));
  process.env.FREEROUTER_HOME = home;
  const db = openDatabase();
  upsertModels(
    db,
    "groq",
    [{ id: "llama:free", contextLength: 8_000, supportsTools: true }],
    "2026-01-01T00:00:00.000Z",
  );
  db.close();
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.FREEROUTER_HOME;
  delete process.env.GROQ_API_KEY;
  await rm(home, { recursive: true, force: true });
});

async function captureLogs(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((message?: unknown) => {
    lines.push(String(message));
  });
  await run();
  return lines;
}

describe("status command", () => {
  it("probes the configured bind and prints routing details", async () => {
    await writeConfig({
      ...createDefaultConfig(),
      port: 1,
      bind: "::1",
      chain: ["groq/llama:free"],
      routes: { coding: ["groq/llama:free"] },
    });

    const db = openDatabase();
    recordUsage(db, {
      provider: "groq",
      modelId: "llama:free",
      status: 200,
      latencyMs: 150,
      tokensIn: 100,
      tokensOut: 50,
      estimated: true,
    });
    db.close();

    const lines = await captureLogs(() => statusCommand().parseAsync(["node", "status"]));
    const output = lines.join("\n");

    expect(output).toContain("Gateway: stopped (http://[::1]:1)");
    expect(output).toContain(
      "Auto route (free/auto): strategy=priority, 1 active (groq/llama:free first)",
    );
    expect(output).toContain("Custom routes: coding");
    expect(output).toContain("Errors (last hour): 0 (0.0%)");
    expect(output).toContain(
      "Usage totals: 1 req, 100 in, 50 out*, 0.0% err, 150ms avg (estimated)",
    );
    expect(output).toContain("Cooldowns: none");
  });

  it("counts active and excluded free/auto models excluding globally disabled ones", async () => {
    const db = openDatabase();
    upsertModels(
      db,
      "groq",
      [
        { id: "llama:free", contextLength: 8_000, supportsTools: true },
        { id: "gemma:free", contextLength: 8_000, supportsTools: true },
        { id: "qwen:free", contextLength: 8_000, supportsTools: true },
      ],
      "2026-01-01T00:00:00.000Z",
    );
    db.close();

    await writeConfig({
      ...createDefaultConfig(),
      port: 1,
      auto_disabled: ["groq/gemma:free"],
      disabled_models: ["groq/qwen:free"],
    });

    const lines = await captureLogs(() => statusCommand().parseAsync(["node", "status"]));
    expect(lines.join("\n")).toContain(
      "Auto route (free/auto): strategy=priority, 1 active, 1 excluded",
    );
  });

  it("includes the bind and routing state in JSON output", async () => {
    await writeConfig({
      ...createDefaultConfig(),
      port: 9999,
      bind: "0.0.0.0",
      chain: ["groq/llama:free"],
      routes: { coding: ["groq/llama:free"] },
    });

    const lines = await captureLogs(() => statusCommand().parseAsync(["node", "status", "--json"]));
    const status = JSON.parse(lines.join("\n")) as Record<string, unknown>;

    expect(status).toMatchObject({
      bind: "0.0.0.0",
      port: 9999,
      chain: ["groq/llama:free"],
      auto_strategy: "priority",
      routes: ["coding"],
      route_strategies: {},
      usage_totals: {
        requests: 0,
        tokens_in: 0,
        tokens_out: 0,
        estimated: false,
      },
    });
  });
});

describe("models command", () => {
  it("marks disabled models and can hide them", async () => {
    process.env.GROQ_API_KEY = "sk-groq";
    await writeConfig({
      ...createDefaultConfig(),
      disabled_models: ["groq/llama:free"],
    });

    const lines = await captureLogs(() => modelsCommand().parseAsync(["node", "models"]));
    expect(lines.join("\n")).toContain("groq/llama:free");
    expect(lines.join("\n")).toContain("[disabled]");

    const enabled = await captureLogs(() =>
      modelsCommand().parseAsync(["node", "models", "--enabled"]),
    );
    expect(enabled.join("\n")).not.toContain("groq/llama:free");
  });

  it("reports the disabled flag in JSON", async () => {
    process.env.GROQ_API_KEY = "sk-groq";
    await writeConfig({
      ...createDefaultConfig(),
      disabled_providers: ["groq"],
    });

    const lines = await captureLogs(() => modelsCommand().parseAsync(["node", "models", "--json"]));
    const rows = JSON.parse(lines.join("\n")) as Array<{
      model: string;
      disabled: boolean;
      configured: boolean;
    }>;

    expect(rows.find((row) => row.model === "groq/llama:free")).toMatchObject({
      disabled: true,
      configured: true,
    });
  });

  it("hides models from unconfigured providers by default and reveals them with --all", async () => {
    await writeConfig(createDefaultConfig());

    const defaultLines = await captureLogs(() => modelsCommand().parseAsync(["node", "models"]));
    expect(defaultLines.join("\n")).toContain("freerouter models --all");
    expect(defaultLines.join("\n")).not.toContain("groq/llama:free");

    const allLines = await captureLogs(() =>
      modelsCommand().parseAsync(["node", "models", "--all"]),
    );
    expect(allLines.join("\n")).toContain("groq/llama:free");
    expect(allLines.join("\n")).toContain("[no key]");

    const allJson = await captureLogs(() =>
      modelsCommand().parseAsync(["node", "models", "--all", "--json"]),
    );
    const rows = JSON.parse(allJson.join("\n")) as Array<{ model: string; configured: boolean }>;
    expect(rows.find((row) => row.model === "groq/llama:free")?.configured).toBe(false);
  });

  it("includes keyless custom providers without requiring a key", async () => {
    await writeConfig(createDefaultConfig());
    await writeUserProvider({
      id: "localmock",
      name: "Local Mock",
      base_url: "http://127.0.0.1:9999/v1",
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    });
    const db = openDatabase();
    upsertModels(
      db,
      "localmock",
      [{ id: "dev:free", contextLength: 4096, supportsTools: false }],
      "2026-01-01T00:00:00.000Z",
    );
    db.close();

    const lines = await captureLogs(() => modelsCommand().parseAsync(["node", "models"]));
    expect(lines.join("\n")).toContain("localmock/dev:free");
    expect(lines.join("\n")).not.toContain("groq/llama:free");
  });
});

describe("providers command", () => {
  it("marks disabled providers and can hide them", async () => {
    await writeConfig({
      ...createDefaultConfig(),
      disabled_providers: ["groq"],
    });

    const lines = await captureLogs(() => providersCommand().parseAsync(["node", "providers"]));
    const groq = lines.find((line) => line.startsWith("groq"));
    expect(groq).toContain("[disabled]");

    const enabled = await captureLogs(() =>
      providersCommand().parseAsync(["node", "providers", "--enabled"]),
    );
    expect(enabled.some((line) => line.startsWith("groq"))).toBe(false);
  });

  it("reports the disabled flag in JSON", async () => {
    await writeConfig({
      ...createDefaultConfig(),
      disabled_providers: ["groq"],
    });

    const lines = await captureLogs(() =>
      providersCommand().parseAsync(["node", "providers", "--json"]),
    );
    const body = JSON.parse(lines.join("\n")) as {
      providers: Array<{
        id: string;
        disabled: boolean;
        description: string | null;
        limits: { requests_per_minute?: number; requests_per_day?: number } | null;
        caveats: string[];
      }>;
    };

    expect(body.providers.find((provider) => provider.id === "groq")?.disabled).toBe(true);
    const gemini = body.providers.find((provider) => provider.id === "gemini");
    expect(gemini?.description).toContain("Gemini");
    expect(gemini?.limits?.requests_per_minute).toBe(15);
    expect(gemini?.caveats[0]).toContain("training");
  });
});
