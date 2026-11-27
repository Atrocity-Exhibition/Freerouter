import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keysPath } from "../../src/config/paths";
import {
  encryptedFileExists,
  readEncryptedFile,
  writeEncryptedFile,
} from "../../src/keys/encrypted-file";
import { FreerouterError } from "../../src/util/errors";

const PASSPHRASE = "correct horse battery staple";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-keys-"));
  process.env.FREEROUTER_HOME = home;
});

afterEach(async () => {
  delete process.env.FREEROUTER_HOME;
  await rm(home, { recursive: true, force: true });
});

describe("encrypted key file", () => {
  it("round-trips keys without storing plaintext", async () => {
    await writeEncryptedFile({ unorouter: "sk-secret-value" }, PASSPHRASE);

    expect(await encryptedFileExists()).toBe(true);
    await expect(readEncryptedFile(PASSPHRASE)).resolves.toEqual({
      unorouter: "sk-secret-value",
    });

    const raw = await readFile(keysPath(), "utf8");
    expect(raw).not.toContain("sk-secret-value");
    expect(raw).not.toContain("unorouter");

    const mode = (await stat(keysPath())).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("rejects a wrong passphrase and explains how to reset", async () => {
    await writeEncryptedFile({ unorouter: "sk-secret-value" }, PASSPHRASE);

    await expect(readEncryptedFile("wrong passphrase")).rejects.toThrow(
      /move the file aside[\s\S]*keys\.enc\.bak/,
    );
  });

  it("rejects a tampered file", async () => {
    await writeEncryptedFile({ unorouter: "sk-secret-value" }, PASSPHRASE);
    const raw = JSON.parse(await readFile(keysPath(), "utf8")) as { data: string };
    raw.data = `${raw.data.slice(0, -4)}AAAA`;
    await writeFile(keysPath(), JSON.stringify(raw), "utf8");

    await expect(readEncryptedFile(PASSPHRASE)).rejects.toBeInstanceOf(FreerouterError);
  });

  it("reports a missing key file", async () => {
    await expect(encryptedFileExists()).resolves.toBe(false);
  });
});
