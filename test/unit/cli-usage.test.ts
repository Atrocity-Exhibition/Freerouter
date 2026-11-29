import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usageCommand } from "../../src/cli/commands/usage";
import { openDatabase } from "../../src/store/db";
import { recordUsage } from "../../src/store/usage";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-cli-usage-"));
  process.env.FREEROUTER_HOME = home;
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

describe("usage command", () => {
  it("reports empty usage cleanly", async () => {
    const db = openDatabase();
    db.close();

    const lines = await captureLogs(() => usageCommand().parseAsync(["node", "usage"]));
    expect(lines.join("\n")).toContain("No usage recorded in the last 7d.");
  });

  it("prints table by model, provider, and day with estimated marker", async () => {
    const now = Date.now();
    const recent1 = new Date(now - 60 * 60 * 1000).toISOString();
    const recent2 = new Date(now - 2 * 60 * 60 * 1000).toISOString();
    const old = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString();

    const db = openDatabase();
    recordUsage(db, {
      ts: recent1,
      provider: "groq",
      modelId: "llama:free",
      status: 200,
      latencyMs: 120,
      tokensIn: 100,
      tokensOut: 40,
      estimated: false,
    });
    recordUsage(db, {
      ts: recent2,
      provider: "openrouter",
      modelId: "qwen:free",
      status: 200,
      latencyMs: 240,
      tokensIn: 20,
      tokensOut: 10,
      estimated: true,
    });
    recordUsage(db, {
      ts: old,
      provider: "nvidia",
      modelId: "nemotron",
      status: 200,
      latencyMs: 500,
      tokensIn: 999,
      tokensOut: 999,
    });
    db.close();

    const byModel = await captureLogs(() =>
      usageCommand().parseAsync(["node", "usage", "--since", "7d", "--by", "model"]),
    );
    const modelOutput = byModel.join("\n");
    expect(modelOutput).toContain("groq/llama:free");
    expect(modelOutput).toContain("openrouter/qwen:free");
    expect(modelOutput).not.toContain("nvidia/nemotron");
    expect(modelOutput).toContain("*");
    expect(modelOutput).toContain("estimated");

    const byProvider = await captureLogs(() =>
      usageCommand().parseAsync(["node", "usage", "--since", "7d", "--by", "provider"]),
    );
    expect(byProvider.join("\n")).toContain("groq");
    expect(byProvider.join("\n")).toContain("openrouter");

    const byDay = await captureLogs(() =>
      usageCommand().parseAsync(["node", "usage", "--since", "7d", "--by", "day"]),
    );
    expect(byDay.join("\n")).toContain(recent1.slice(0, 10));
  });

  it("outputs JSON and validates --since and --by", async () => {
    const db = openDatabase();
    recordUsage(db, {
      provider: "groq",
      modelId: "llama:free",
      status: 200,
      latencyMs: 100,
      tokensIn: 10,
      tokensOut: 5,
      estimated: true,
    });
    db.close();

    const lines = await captureLogs(() =>
      usageCommand().parseAsync(["node", "usage", "--since", "24h", "--by", "provider", "--json"]),
    );
    const parsed = JSON.parse(lines.join("\n")) as {
      by: string;
      since: string;
      totals: { requests: number; tokens_in: number; tokens_out: number; estimated: boolean };
      rows: Array<{ key: string }>;
    };
    expect(parsed.by).toBe("provider");
    expect(parsed.since).toBe("24h");
    expect(parsed.totals).toMatchObject({
      requests: 1,
      tokens_in: 10,
      tokens_out: 5,
      estimated: true,
    });
    expect(parsed.rows[0]?.key).toBe("groq");

    await expect(
      usageCommand().parseAsync(["node", "usage", "--by", "invalid"]),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      usageCommand().parseAsync(["node", "usage", "--since", "invalid"]),
    ).rejects.toMatchObject({ exitCode: 2 });
  });
});
