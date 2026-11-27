import { createRequire } from "node:module";
import type { Entry } from "@napi-rs/keyring";

const SERVICE = "freerouter";
const ACCOUNT_PREFIX = "provider:";
const AVAILABILITY_PROBE = "__availability_probe__";

type KeyringModule = typeof import("@napi-rs/keyring");

let cached: KeyringModule | null | undefined;
let availability: boolean | undefined;

function loadKeyring(): KeyringModule | null {
  if (cached !== undefined) {
    return cached;
  }
  try {
    const require = createRequire(import.meta.url);
    cached = require("@napi-rs/keyring") as KeyringModule;
  } catch {
    cached = null;
  }
  return cached;
}

function entryFor(providerId: string): Entry {
  const keyring = loadKeyring();
  if (!keyring) {
    throw new Error("OS keychain is unavailable.");
  }
  return new keyring.Entry(SERVICE, `${ACCOUNT_PREFIX}${providerId}`, {
    linux: { store: "secret-service" },
  });
}

export function keychainAvailable(): boolean {
  if (availability !== undefined) {
    return availability;
  }
  try {
    // getPassword on a missing account returns null when the keychain works and
    // throws when the backend is unavailable. It does not create any entry.
    entryFor(AVAILABILITY_PROBE).getPassword();
    availability = true;
  } catch {
    availability = false;
  }
  return availability;
}

export function keychainGet(providerId: string): string | undefined {
  if (!keychainAvailable()) {
    return undefined;
  }
  try {
    const value = entryFor(providerId).getPassword();
    return value && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export function keychainSet(providerId: string, secret: string): boolean {
  if (!keychainAvailable()) {
    return false;
  }
  try {
    const entry = entryFor(providerId);
    entry.setPassword(secret);
    return entry.getPassword() === secret;
  } catch {
    return false;
  }
}

export function keychainDelete(providerId: string): boolean {
  if (!keychainAvailable()) {
    return false;
  }
  try {
    entryFor(providerId).deletePassword();
    return true;
  } catch {
    return false;
  }
}
