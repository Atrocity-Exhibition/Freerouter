import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { keysPath, legacyKeysPath } from "../config/paths";
import { atomicWriteFile } from "../util/atomic-write";
import { FreerouterError } from "../util/errors";

const keyFileSchema = z.object({
  version: z.literal(1),
  keys: z.record(z.string(), z.string()),
});

export type KeyMap = Record<string, string>;

let legacyWarned = false;

export async function keyFileExists(): Promise<boolean> {
  return fileExists(keysPath());
}

export async function legacyKeyFileExists(): Promise<boolean> {
  return fileExists(legacyKeysPath());
}

/**
 * Warn once per process when the pre-passphrase-removal encrypted file is
 * still present. Its contents cannot be read without the old passphrase, so
 * the only safe action is to re-enter keys.
 */
export async function warnLegacyKeyFile(): Promise<void> {
  if (legacyWarned || !(await legacyKeyFileExists())) {
    return;
  }
  legacyWarned = true;
  console.warn(
    `warning: ${legacyKeysPath()} is a legacy encrypted key file and is no longer used.\n` +
      "Re-enter keys with `freerouter key set <provider>` or `freerouter setup`, then remove the old file:\n" +
      `  rm ${legacyKeysPath()}`,
  );
}

export function resetLegacyKeyWarning(): void {
  legacyWarned = false;
}

export async function readKeyFile(): Promise<KeyMap> {
  let raw: string;
  try {
    raw = await readFile(keysPath(), "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      throw new FreerouterError(`No key file found at ${keysPath()}.`);
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FreerouterError(`Key file ${keysPath()} is not valid JSON.`);
  }

  const result = keyFileSchema.safeParse(parsed);
  if (!result.success) {
    throw new FreerouterError(`Key file ${keysPath()} has an unsupported format.`);
  }
  return result.data.keys;
}

export async function writeKeyFile(keys: KeyMap): Promise<void> {
  await atomicWriteFile(keysPath(), JSON.stringify({ version: 1, keys }, null, 2));
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
