import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { keysPath } from "../config/paths";
import { FreerouterError } from "../util/errors";

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;

const encryptedFileSchema = z.object({
  version: z.literal(1),
  kdf: z.object({
    name: z.literal("scrypt"),
    salt: z.string().min(1),
    N: z.literal(SCRYPT_N),
    r: z.literal(SCRYPT_R),
    p: z.literal(SCRYPT_P),
  }),
  cipher: z.object({
    name: z.literal("aes-256-gcm"),
    iv: z.string().min(1),
    tag: z.string().min(1),
  }),
  data: z.string(),
});

const keysPayloadSchema = z.object({
  version: z.literal(1),
  keys: z.record(z.string(), z.string()),
});

export type KeyMap = Record<string, string>;

export async function encryptedFileExists(): Promise<boolean> {
  try {
    await stat(keysPath());
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export async function readEncryptedFile(passphrase: string): Promise<KeyMap> {
  let raw: string;
  try {
    raw = await readFile(keysPath(), "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      throw new FreerouterError("No encrypted key file found.");
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FreerouterError(`Key file ${keysPath()} is not valid JSON.`);
  }

  const file = encryptedFileSchema.safeParse(parsed);
  if (!file.success) {
    throw new FreerouterError(`Key file ${keysPath()} has an unsupported format.`);
  }

  const salt = Buffer.from(file.data.kdf.salt, "base64");
  const iv = Buffer.from(file.data.cipher.iv, "base64");
  const tag = Buffer.from(file.data.cipher.tag, "base64");
  const ciphertext = Buffer.from(file.data.data, "base64");
  const key = deriveKey(passphrase, salt);

  let plaintext: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    const envHint = process.env.FREEROUTER_PASSPHRASE
      ? "Check FREEROUTER_PASSPHRASE against the passphrase used to create the file."
      : "Set FREEROUTER_PASSPHRASE to the correct passphrase.";
    throw new FreerouterError(
      `Could not decrypt ${keysPath()}. The passphrase is wrong or the file is corrupted. ${envHint}\nTo start over, move the file aside:\n  mv ${keysPath()} ${keysPath()}.bak`,
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(plaintext);
  } catch {
    throw new FreerouterError(`Key file ${keysPath()} contains invalid data.`);
  }

  const result = keysPayloadSchema.safeParse(payload);
  if (!result.success) {
    throw new FreerouterError(`Key file ${keysPath()} contains invalid data.`);
  }
  return result.data.keys;
}

export async function writeEncryptedFile(keys: KeyMap, passphrase: string): Promise<void> {
  const salt = randomBytes(SALT_LENGTH);
  const iv = randomBytes(IV_LENGTH);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = JSON.stringify({ version: 1, keys } satisfies { version: 1; keys: KeyMap });
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  const file = {
    version: 1 as const,
    kdf: {
      name: "scrypt" as const,
      salt: salt.toString("base64"),
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    },
    cipher: {
      name: "aes-256-gcm" as const,
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
    },
    data: ciphertext.toString("base64"),
  };

  await mkdir(dirname(keysPath()), { recursive: true });
  const temporary = `${keysPath()}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(file, null, 2), { encoding: "utf8", mode: 0o600 });
  await rename(temporary, keysPath());
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
