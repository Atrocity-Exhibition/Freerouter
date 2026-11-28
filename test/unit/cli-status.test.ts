import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelsCommand } from "../../src/cli/commands/models";
import { providersCommand } from "../../src/cli/commands/providers";
import { statusCommand } from "../../src/cli/commands/status";
import { writeConfig } from "../../src/config/load";
import { createDefaultConfig } from "../../src/config/schema";
import { openDatabase } from "../../src/store/db";
import { upsertModels } from "../../src/store/models";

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
      default_model: "groq/llama:free",
      chain: ["groq/llama:free"],
      routes: { coding: ["groq/llama:free"] },
      fallback: true,
    });

    const lines = await captureLogs(() => statusCommand().parseAsync(["node", "status"]));
    const output = lines.join("\n");

    expect(output).toContain("Gateway: stopped (http://[::1]:1)");
    expect(output).toContain("Default model: groq/llama:free");
    expect(output).toContain("Fallback chain: groq/llama:free");
    expect(output).toContain("Custom routes: coding");
    expect(output).toContain("Explicit-model fallback: enabled");
    expect(output).toContain("Errors (last hour): 0 (0.0%)");
    expect(output).toContain("Cooldowns: none");
  });

  it("includes the bind and routing state in JSON output", async () => {
    await writeConfig({
      ...createDefaultConfig(),
      port: 9999,
      bind: "0.0.0.0",
      default_model: "groq/llama:free",
      chain: ["groq/llama:free"],
      routes: { coding: ["groq/llama:free"] },
      fallback: true,
    });

    const lines = await captureLogs(() => statusCommand().parseAsync(["node", "status", "--json"]));
    const status = JSON.parse(lines.join("\n")) as Record<string, unknown>;

    expect(status).toMatchObject({
      bind: "0.0.0.0",
      port: 9999,
      default_model: "groq/llama:free",
      chain: ["groq/llama:free"],
      routes: ["coding"],
      fallback: true,
    });
  });
});

describe("models command", () => {
  it("marks disabled models and can hide them", async () => {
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
    await writeConfig({
      ...createDefaultConfig(),
      disabled_providers: ["groq"],
    });

    const lines = await captureLogs(() => modelsCommand().parseAsync(["node", "models", "--json"]));
    const rows = JSON.parse(lines.join("\n")) as Array<{ model: string; disabled: boolean }>;

    expect(rows.find((row) => row.model === "groq/llama:free")?.disabled).toBe(true);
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
      providers: Array<{ id: string; disabled: boolean }>;
    };

    expect(body.providers.find((provider) => provider.id === "groq")?.disabled).toBe(true);
  });
});
