import { homedir } from "node:os";
import { join } from "node:path";

export function freerouterHome(): string {
  const override = process.env.FREEROUTER_HOME;
  return override && override.length > 0 ? override : join(homedir(), ".freerouter");
}

export function configPath(): string {
  return join(freerouterHome(), "config.yaml");
}

export function providersDir(): string {
  return join(freerouterHome(), "providers");
}

export function keysPath(): string {
  return join(freerouterHome(), "keys.json");
}

/** Pre-passphrase-removal key file. Detected only to warn the user. */
export function legacyKeysPath(): string {
  return join(freerouterHome(), "keys.enc");
}

export function cachePath(): string {
  return join(freerouterHome(), "cache.db");
}

export function logsDir(): string {
  return join(freerouterHome(), "logs");
}
