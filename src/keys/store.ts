import { rm } from "node:fs/promises";
import { keysPath } from "../config/paths";
import type { Provider } from "../registry/schema";
import { type KeyMap, keyFileExists, readKeyFile, writeKeyFile } from "./key-file";
import { keychainAvailable, keychainDelete, keychainGet, keychainSet } from "./keychain";

export type StagedKeyChange = { action: "set"; key: string } | { action: "delete" };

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

interface FileStoragePlan {
  kind: "file";
  keys: KeyMap;
}

export type KeyStoragePlan = { kind: "keychain" } | FileStoragePlan;

type ProviderKeyInfo = Pick<Provider, "id" | "key_env">;

function keychainAllowed(): boolean {
  return process.env.FREEROUTER_KEY_STORE !== "file";
}

export async function readStoredKeys(providerIds: string[]): Promise<Map<string, StoredKey>> {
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

  if (missing.length === 0 || !(await keyFileExists())) {
    return result;
  }

  const keys = await readKeyFile();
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
  const keys = (await keyFileExists()) ? await readKeyFile() : {};
  return { kind: "file", keys };
}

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
      if (await keyFileExists()) {
        const keys = await readKeyFile();
        if (Object.hasOwn(keys, providerId)) {
          delete keys[providerId];
          await writeKeyFile(keys);
        }
      }
      return "keychain";
    }
    // The keychain became unavailable after the preflight. Fall back to the
    // local key file rather than losing the key.
    const filePlan = await prepareFileStorage();
    filePlan.keys[providerId] = key;
    await writeKeyFile(filePlan.keys);
    return "file";
  }

  plan.keys[providerId] = key;
  await writeKeyFile(plan.keys);
  return "file";
}

export async function deleteStoredKey(
  providerId: string,
): Promise<{ keychain: boolean; file: boolean }> {
  const removedKeychain = keychainAllowed() ? keychainDelete(providerId) : false;
  let removedFile = false;

  if (await keyFileExists()) {
    const keys = await readKeyFile();
    if (Object.hasOwn(keys, providerId)) {
      delete keys[providerId];
      await writeKeyFile(keys);
      removedFile = true;
    }
  }

  return { keychain: removedKeychain, file: removedFile };
}

export async function resolveProviderKeys(
  providers: ProviderKeyInfo[],
): Promise<Map<string, ResolvedKey>> {
  const withoutEnv = providers.filter(
    (provider) => !(provider.key_env && process.env[provider.key_env]),
  );
  const stored =
    withoutEnv.length > 0
      ? await readStoredKeys(withoutEnv.map((provider) => provider.id))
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

/**
 * Whether any provider key is configured through the environment, the OS
 * keychain, or the local key file.
 */
export async function hasConfiguredKeys(providers: ProviderKeyInfo[]): Promise<boolean> {
  if (providers.some((provider) => provider.key_env && process.env[provider.key_env])) {
    return true;
  }
  try {
    const stored = await readStoredKeys(providers.map((provider) => provider.id));
    if (stored.size > 0) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

export async function applyStagedKeyChanges(
  changes: Map<string, StagedKeyChange>,
): Promise<{ applied: string[]; rollback: () => Promise<void> }> {
  if (changes.size === 0) {
    return {
      applied: [],
      rollback: async () => {},
    };
  }

  const useKeychain = keychainAllowed() && keychainAvailable();
  const fileExists = await keyFileExists();

  let fileKeys: KeyMap | undefined;
  let prevFileKeys: KeyMap | undefined;

  if (fileExists) {
    fileKeys = await readKeyFile();
    prevFileKeys = { ...fileKeys };
  }

  const prevKeychainValues = new Map<string, string | undefined>();
  if (keychainAllowed()) {
    for (const providerId of changes.keys()) {
      prevKeychainValues.set(providerId, keychainGet(providerId));
    }
  }

  const applied: string[] = [];
  let fileMutated = false;

  const ensureFileKeys = async (): Promise<KeyMap> => {
    if (fileKeys) {
      return fileKeys;
    }
    const exists = await keyFileExists();
    fileKeys = exists ? await readKeyFile() : {};
    if (exists && !prevFileKeys) {
      prevFileKeys = { ...fileKeys };
    }
    return fileKeys;
  };

  try {
    for (const [providerId, change] of changes.entries()) {
      if (change.action === "set") {
        if (useKeychain && keychainSet(providerId, change.key)) {
          if (fileKeys && Object.hasOwn(fileKeys, providerId)) {
            delete fileKeys[providerId];
            fileMutated = true;
          }
        } else {
          const keys = await ensureFileKeys();
          keys[providerId] = change.key;
          fileMutated = true;
        }
      } else {
        if (keychainAllowed()) {
          keychainDelete(providerId);
        }
        if (fileKeys && Object.hasOwn(fileKeys, providerId)) {
          delete fileKeys[providerId];
          fileMutated = true;
        }
      }
      applied.push(providerId);
    }

    if (fileMutated && fileKeys) {
      await writeKeyFile(fileKeys);
    }
  } catch (error) {
    await rollbackChanges(prevKeychainValues, prevFileKeys, fileMutated, fileExists);
    throw error;
  }

  return {
    applied,
    rollback: async () => {
      await rollbackChanges(prevKeychainValues, prevFileKeys, fileMutated, fileExists);
    },
  };
}

async function rollbackChanges(
  prevKeychainValues: Map<string, string | undefined>,
  prevFileKeys: KeyMap | undefined,
  fileMutated: boolean,
  fileExistedBefore: boolean,
): Promise<void> {
  if (keychainAllowed()) {
    for (const [providerId, prevValue] of prevKeychainValues.entries()) {
      if (prevValue === undefined) {
        keychainDelete(providerId);
      } else {
        keychainSet(providerId, prevValue);
      }
    }
  }

  if (!fileMutated) {
    return;
  }

  if (fileExistedBefore && prevFileKeys) {
    await writeKeyFile(prevFileKeys);
  } else if (!fileExistedBefore) {
    await rm(keysPath(), { force: true });
  }
}
