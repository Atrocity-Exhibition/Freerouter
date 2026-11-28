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

async function askPassword(
  message: string,
  validate?: (value: string | undefined) => string | undefined,
): Promise<string> {
  const value = await password({ message, mask: "*", validate });
  if (isCancel(value)) {
    throw new FreerouterError("Operation cancelled.");
  }
  return typeof value === "string" ? value : "";
}

export function validateNewPassphraseInput(value: string | undefined): string | undefined {
  if (!value || value.length < MIN_PASSPHRASE_LENGTH) {
    return `The passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`;
  }
  return undefined;
}

export function validateConfirmPassphraseInput(
  expected: string,
  value: string | undefined,
): string | undefined {
  if (value !== expected) {
    return "Passphrases do not match.";
  }
  return undefined;
}

function validatePassphrase(value: string): string {
  const message = validateNewPassphraseInput(value);
  if (message) {
    throw new FreerouterError(message);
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

  const first = validatePassphrase(
    await askPassword("Create a passphrase for keys.enc", validateNewPassphraseInput),
  );
  const second = await askPassword("Confirm passphrase", (value) =>
    validateConfirmPassphraseInput(first, value),
  );
  if (first !== second) {
    throw new FreerouterError("Passphrases do not match.");
  }
  return first;
}
