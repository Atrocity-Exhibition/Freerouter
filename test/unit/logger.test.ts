import { access, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { logRequest, resetLogPruneState } from "../../src/util/logger";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-logs-"));
  process.env.FREEROUTER_HOME = home;
  resetLogPruneState();
});

afterEach(async () => {
  delete process.env.FREEROUTER_HOME;
  await rm(home, { recursive: true, force: true });
});

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const ENTRY = { method: "POST", path: "/v1/chat/completions", status: 200, latency_ms: 5 };

describe("logRequest", () => {
  it("prunes old logs at most once per day", async () => {
    const directory = join(home, "logs");
    await mkdir(directory, { recursive: true });
    const old = join(directory, "2020-01-01.log");
    const day = new Date("2026-01-10T12:00:00.000Z");
    const oldTime = new Date(day.getTime() - 8 * 24 * 60 * 60 * 1000);
    await writeFile(old, "old\n", "utf8");
    await utimes(old, oldTime, oldTime);

    await logRequest(ENTRY, day);
    expect(await exists(old)).toBe(false);

    // Same UTC day: the file is recreated but pruning must not run again.
    await writeFile(old, "old\n", "utf8");
    await utimes(old, oldTime, oldTime);
    await logRequest(ENTRY, day);
    expect(await exists(old)).toBe(true);

    // A new UTC day prunes again.
    await logRequest(ENTRY, new Date("2026-01-11T00:00:01.000Z"));
    expect(await exists(old)).toBe(false);
  });

  it("writes metadata-only JSON lines", async () => {
    const day = new Date("2026-01-10T12:00:00.000Z");
    await logRequest(ENTRY, day);

    const raw = await readFile(join(home, "logs", "2026-01-10.log"), "utf8");
    const entry = JSON.parse(raw.trim()) as Record<string, unknown>;
    expect(entry).toMatchObject({ method: "POST", path: "/v1/chat/completions", status: 200 });
    expect(JSON.stringify(entry)).not.toContain("messages");
    expect((await readdir(join(home, "logs"))).some((file) => file.includes(".tmp-"))).toBe(false);
  });
});
