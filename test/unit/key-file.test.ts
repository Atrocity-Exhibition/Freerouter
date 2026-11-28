import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keysPath, legacyKeysPath } from "../../src/config/paths";
import {
  keyFileExists,
  legacyKeyFileExists,
  readKeyFile,
  resetLegacyKeyWarning,
  warnLegacyKeyFile,
  writeKeyFile,
} from "../../src/keys/key-file";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-keys-"));
  process.env.FREEROUTER_HOME = home;
  resetLegacyKeyWarning();
});

afterEach(async () => {
  delete process.env.FREEROUTER_HOME;
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

describe("key file", () => {
  it("round-trips keys in a private file", async () => {
    await writeKeyFile({ unorouter: "sk-secret-value" });

    expect(await keyFileExists()).toBe(true);
    await expect(readKeyFile()).resolves.toEqual({ unorouter: "sk-secret-value" });

    const raw = await readFile(keysPath(), "utf8");
    expect(JSON.parse(raw)).toEqual({ version: 1, keys: { unorouter: "sk-secret-value" } });
    expect((await stat(keysPath())).mode & 0o777).toBe(0o600);
  });

  it("rejects invalid JSON", async () => {
    await writeFile(keysPath(), "not json", "utf8");

    await expect(readKeyFile()).rejects.toThrow(/not valid JSON/);
  });

  it("rejects an unsupported format", async () => {
    await writeFile(keysPath(), JSON.stringify({ version: 2, keys: {} }), "utf8");

    await expect(readKeyFile()).rejects.toThrow(/unsupported format/);
  });

  it("reports a missing key file", async () => {
    expect(await keyFileExists()).toBe(false);
    await expect(readKeyFile()).rejects.toThrow(/No key file/);
  });

  it("warns once about a legacy keys.enc", async () => {
    await writeFile(legacyKeysPath(), "{}", "utf8");
    expect(await legacyKeyFileExists()).toBe(true);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await warnLegacyKeyFile();
    await warnLegacyKeyFile();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("keys.enc");
  });
});
