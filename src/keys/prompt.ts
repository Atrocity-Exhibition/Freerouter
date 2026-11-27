import { isCancel, password } from "@clack/prompts";
import { FreerouterError } from "../util/errors";

const MIN_PASSPHRASE_LENGTH = 8;
const PASSPHRASE_ENV = "FREEROUTER_PASSPHRASE";

function passphraseFromEnv(): string | undefined {
  const value = process.env[PASSPHRASE_ENV];
  return value && value.length > 0 ? value : undefined;
}

function requireTty(): void {
  if (!process.stdin.isTTY) {
    throw new FreerouterError(
      `A passphrase is required for keys.enc. Set ${PASSPHRASE_ENV} or use an OS keychain.`,
    );
  }
}

async function askPassword(message: string): Promise<string> {
  const value = await password({ message, mask: "*" });
  if (isCancel(value)) {
    throw new FreerouterError("Operation cancelled.");
  }
  return typeof value === "string" ? value : "";
}

function validatePassphrase(value: string): string {
  if (value.length < MIN_PASSPHRASE_LENGTH) {
    throw new FreerouterError(
      `The passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`,
    );
  }
  return value;
}

export async function promptSecret(message: string): Promise<string> {
  requireTty();
  return askPassword(message);
}

export async function getPassphraseForRead(allowPrompt = true): Promise<string> {
  const fromEnv = passphraseFromEnv();
  if (fromEnv) {
    return fromEnv;
  }
  if (!allowPrompt) {
    throw new FreerouterError(
      `keys.enc requires a passphrase. Set ${PASSPHRASE_ENV} for non-interactive use.`,
    );
  }
  requireTty();
  return askPassword("Passphrase for keys.enc");
}

export async function getPassphraseForCreate(allowPrompt = true): Promise<string> {
  const fromEnv = passphraseFromEnv();
  if (fromEnv) {
    return validatePassphrase(fromEnv);
  }
  if (!allowPrompt) {
    throw new FreerouterError(
      `keys.enc requires a passphrase. Set ${PASSPHRASE_ENV} for non-interactive use.`,
    );
  }
  requireTty();

  const first = validatePassphrase(await askPassword("Create a passphrase for keys.enc"));
  const second = await askPassword("Confirm passphrase");
  if (first !== second) {
    throw new FreerouterError("Passphrases do not match.");
  }
  return first;
}
