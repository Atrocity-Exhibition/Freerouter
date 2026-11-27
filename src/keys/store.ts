import type { Provider } from "../registry/schema";
import type { KeyMap } from "./encrypted-file";
import { encryptedFileExists, readEncryptedFile, writeEncryptedFile } from "./encrypted-file";
import { keychainAvailable, keychainDelete, keychainGet, keychainSet } from "./keychain";
import { getPassphraseForCreate, getPassphraseForRead } from "./prompt";

export type KeySource = "env" | "keychain" | "file";
export type StoredKeySource = Exclude<KeySource, "env">;

export interface StoredKey {
  key: string;
  source: StoredKeySource;
}

export interface ResolvedKey {
  key: string;
  source: KeySource;
}

export interface KeyOptions {
  allowPrompt?: boolean;
}

interface FileStoragePlan {
  kind: "file";
  keys: KeyMap;
  passphrase: string;
}

export type KeyStoragePlan = { kind: "keychain" } | FileStoragePlan;

type ProviderKeyInfo = Pick<Provider, "id" | "key_env">;

function keychainAllowed(): boolean {
  return process.env.FREEROUTER_KEY_STORE !== "file";
}

export async function readStoredKeys(
  providerIds: string[],
  options: KeyOptions = {},
): Promise<Map<string, StoredKey>> {
  const result = new Map<string, StoredKey>();
  const missing: string[] = [];

  for (const providerId of providerIds) {
    if (!keychainAllowed()) {
      missing.push(providerId);
      continue;
    }
    const key = keychainGet(providerId);
    if (key) {
      result.set(providerId, { key, source: "keychain" });
    } else {
      missing.push(providerId);
    }
  }

  if (missing.length === 0 || !(await encryptedFileExists())) {
    return result;
  }

  const keys = await readEncryptedFile(await getPassphraseForRead(options.allowPrompt));
  for (const providerId of missing) {
    const key = keys[providerId];
    if (key) {
      result.set(providerId, { key, source: "file" });
    }
  }
  return result;
}

export async function setStoredKey(providerId: string, key: string): Promise<StoredKeySource> {
  return setPreparedKey(await prepareKeyStorage(), providerId, key);
}

async function prepareFileStorage(): Promise<FileStoragePlan> {
  const exists = await encryptedFileExists();
  const passphrase = exists ? await getPassphraseForRead() : await getPassphraseForCreate();
  const keys = exists ? await readEncryptedFile(passphrase) : {};
  return { kind: "file", keys, passphrase };
}

/**
 * Resolve the storage backend and unlock the encrypted file before asking for
 * the provider secret. A wrong passphrase then fails before the user types a
 * key.
 */
export async function prepareKeyStorage(): Promise<KeyStoragePlan> {
  if (keychainAllowed() && keychainAvailable()) {
    return { kind: "keychain" };
  }
  return prepareFileStorage();
}

export async function setPreparedKey(
  plan: KeyStoragePlan,
  providerId: string,
  key: string,
): Promise<StoredKeySource> {
  if (plan.kind === "keychain") {
    if (keychainSet(providerId, key)) {
      return "keychain";
    }
    // The keychain became unavailable after the preflight. Fall back to the
    // encrypted file rather than losing the key.
    const filePlan = await prepareFileStorage();
    filePlan.keys[providerId] = key;
    await writeEncryptedFile(filePlan.keys, filePlan.passphrase);
    return "file";
  }

  plan.keys[providerId] = key;
  await writeEncryptedFile(plan.keys, plan.passphrase);
  return "file";
}

export async function deleteStoredKey(
  providerId: string,
): Promise<{ keychain: boolean; file: boolean }> {
  const removedKeychain = keychainAllowed() ? keychainDelete(providerId) : false;
  let removedFile = false;

  if (await encryptedFileExists()) {
    const passphrase = await getPassphraseForRead();
    const keys = await readEncryptedFile(passphrase);
    if (Object.hasOwn(keys, providerId)) {
      delete keys[providerId];
      await writeEncryptedFile(keys, passphrase);
      removedFile = true;
    }
  }

  return { keychain: removedKeychain, file: removedFile };
}

export async function resolveProviderKeys(
  providers: ProviderKeyInfo[],
  options: KeyOptions = {},
): Promise<Map<string, ResolvedKey>> {
  const withoutEnv = providers.filter(
    (provider) => !(provider.key_env && process.env[provider.key_env]),
  );
  const stored =
    withoutEnv.length > 0
      ? await readStoredKeys(
          withoutEnv.map((provider) => provider.id),
          options,
        )
      : new Map<string, StoredKey>();

  const result = new Map<string, ResolvedKey>();
  for (const provider of providers) {
    const envValue = provider.key_env ? process.env[provider.key_env] : undefined;
    if (envValue) {
      result.set(provider.id, { key: envValue, source: "env" });
      continue;
    }
    const entry = stored.get(provider.id);
    if (entry) {
      result.set(provider.id, entry);
    }
  }
  return result;
}

export function maskKey(key: string): string {
  return key.length <= 4 ? "****" : `****${key.slice(-4)}`;
}
