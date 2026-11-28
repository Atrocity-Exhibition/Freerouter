import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateConfirmPassphraseInput, validateNewPassphraseInput } from "../../src/keys/prompt";
import {
  applyStagedKeyChanges,
  deleteStoredKey,
  maskKey,
  prepareKeyStorage,
  readStoredKeys,
  resolveProviderKeys,
  type StagedKeyChange,
  setPreparedKey,
  setStoredKey,
} from "../../src/keys/store";

const PASSPHRASE = "test-passphrase";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-key-store-"));
  process.env.FREEROUTER_HOME = home;
  process.env.FREEROUTER_KEY_STORE = "file";
  process.env.FREEROUTER_PASSPHRASE = PASSPHRASE;
});

afterEach(async () => {
  delete process.env.FREEROUTER_HOME;
  delete process.env.FREEROUTER_KEY_STORE;
  delete process.env.FREEROUTER_PASSPHRASE;
  delete process.env.UNOROUTER_API_KEY;
  await rm(home, { recursive: true, force: true });
});

describe("key store", () => {
  it("stores and reads keys in the encrypted file", async () => {
    await expect(setStoredKey("unorouter", "sk-123456")).resolves.toBe("file");

    const keys = await readStoredKeys(["unorouter"]);
    expect(keys.get("unorouter")).toEqual({ key: "sk-123456", source: "file" });
  });

  it("preserves other provider keys", async () => {
    await setStoredKey("unorouter", "sk-123456");
    await setStoredKey("other", "sk-abcdef");

    const keys = await readStoredKeys(["unorouter", "other"]);
    expect(keys.get("unorouter")?.key).toBe("sk-123456");
    expect(keys.get("other")?.key).toBe("sk-abcdef");
  });

  it("prepares the file before saving a new provider key", async () => {
    await setStoredKey("unorouter", "sk-123456");
    const plan = await prepareKeyStorage();
    expect(plan.kind).toBe("file");

    await expect(setPreparedKey(plan, "other", "sk-abcdef")).resolves.toBe("file");
    const keys = await readStoredKeys(["unorouter", "other"]);
    expect(keys.get("unorouter")?.key).toBe("sk-123456");
    expect(keys.get("other")?.key).toBe("sk-abcdef");
  });

  it("fails during preparation when the file passphrase is wrong", async () => {
    await setStoredKey("unorouter", "sk-123456");
    process.env.FREEROUTER_PASSPHRASE = "wrong-passphrase";

    await expect(prepareKeyStorage()).rejects.toThrow(/Could not decrypt/);
  });

  it("deletes a stored key", async () => {
    await setStoredKey("unorouter", "sk-123456");
    await expect(deleteStoredKey("unorouter")).resolves.toEqual({
      keychain: false,
      file: true,
    });

    const keys = await readStoredKeys(["unorouter"]);
    expect(keys.size).toBe(0);
  });

  it("prefers environment keys over stored keys", async () => {
    await setStoredKey("unorouter", "sk-stored");
    process.env.UNOROUTER_API_KEY = "sk-env";

    const keys = await resolveProviderKeys([{ id: "unorouter", key_env: "UNOROUTER_API_KEY" }]);
    expect(keys.get("unorouter")).toEqual({ key: "sk-env", source: "env" });
  });

  it("masks keys to their last four characters", () => {
    expect(maskKey("sk-123456")).toBe("****3456");
    expect(maskKey("abc")).toBe("****");
  });

  it("no-ops applyStagedKeyChanges when empty without creating keys.enc", async () => {
    const txn = await applyStagedKeyChanges(new Map());
    expect(txn.applied).toEqual([]);
    await expect(stat(join(home, "keys.enc"))).rejects.toThrow();
    await txn.rollback();
  });

  it("applies batched sets and deletes in one unlock and rolls back cleanly", async () => {
    await setStoredKey("unorouter", "sk-old-uno");
    await setStoredKey("groq", "sk-old-groq");

    const changes = new Map<string, StagedKeyChange>([
      ["unorouter", { action: "delete" }],
      ["groq", { action: "set", key: "sk-new-groq" }],
      ["custom", { action: "set", key: "sk-custom" }],
    ]);

    const txn = await applyStagedKeyChanges(changes);
    expect(txn.applied.sort()).toEqual(["custom", "groq", "unorouter"]);

    const afterApply = await readStoredKeys(["unorouter", "groq", "custom"]);
    expect(afterApply.get("unorouter")).toBeUndefined();
    expect(afterApply.get("groq")?.key).toBe("sk-new-groq");
    expect(afterApply.get("custom")?.key).toBe("sk-custom");

    await txn.rollback();
    const afterRollback = await readStoredKeys(["unorouter", "groq", "custom"]);
    expect(afterRollback.get("unorouter")?.key).toBe("sk-old-uno");
    expect(afterRollback.get("groq")?.key).toBe("sk-old-groq");
    expect(afterRollback.get("custom")).toBeUndefined();
  });

  it("validates passphrase creation length and confirmation inline", () => {
    expect(validateNewPassphraseInput(undefined)).toContain("at least 8");
    expect(validateNewPassphraseInput("1234")).toContain("at least 8");
    expect(validateNewPassphraseInput("12345678")).toBeUndefined();

    expect(validateConfirmPassphraseInput("secret123", "other")).toBe("Passphrases do not match.");
    expect(validateConfirmPassphraseInput("secret123", "secret123")).toBeUndefined();
  });
});
