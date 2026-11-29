import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chainCommand } from "../../src/cli/commands/chain";
import { useCommand } from "../../src/cli/commands/use";
import { loadConfig, writeConfig } from "../../src/config/load";
import { createDefaultConfig } from "../../src/config/schema";
import { isCanonicalModelId } from "../../src/gateway/resolve";
import { openDatabase } from "../../src/store/db";
import { upsertModels } from "../../src/store/models";
import { FreerouterError } from "../../src/util/errors";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-cli-"));
  process.env.FREEROUTER_HOME = home;
  await writeConfig(createDefaultConfig());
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
  delete process.env.FREEROUTER_HOME;
  await rm(home, { recursive: true, force: true });
});

describe("isCanonicalModelId", () => {
  it("accepts provider/model and rejects aliases and bare ids", () => {
    expect(isCanonicalModelId("groq/llama:free")).toBe(true);
    expect(isCanonicalModelId("groq/with/slash:free")).toBe(true);
    expect(isCanonicalModelId("free/auto")).toBe(false);
    expect(isCanonicalModelId("free/default")).toBe(false);
    expect(isCanonicalModelId("freerouter/coding")).toBe(false);
    expect(isCanonicalModelId("llama:free")).toBe(false);
    expect(isCanonicalModelId("groq/")).toBe(false);
  });
});

describe("use command", () => {
  it("rejects aliases without changing the auto route", async () => {
    for (const alias of ["free/auto", "free/default", "freerouter/coding"]) {
      await expect(useCommand().parseAsync(["node", "use", alias])).rejects.toBeInstanceOf(
        FreerouterError,
      );
    }

    expect((await loadConfig()).chain).toEqual([]);
  });

  it("prepends a canonical model to the auto route", async () => {
    await useCommand().parseAsync(["node", "use", "groq/llama:free"]);

    expect((await loadConfig()).chain).toEqual(["groq/llama:free"]);
  });
});

describe("chain set command", () => {
  it("rejects aliases", async () => {
    for (const alias of ["free/auto", "free/default", "freerouter/coding"]) {
      await expect(
        chainCommand().parseAsync(["node", "chain", "set", alias]),
      ).rejects.toBeInstanceOf(FreerouterError);
    }

    expect((await loadConfig()).chain).toEqual([]);
  });

  it("sets canonical models", async () => {
    await chainCommand().parseAsync(["node", "chain", "set", "groq/llama:free"]);

    expect((await loadConfig()).chain).toEqual(["groq/llama:free"]);
  });
});
