import { rm } from "node:fs/promises";
import * as clack from "@clack/prompts";
import { Command } from "commander";
import { freerouterHome } from "../../config/paths";
import { keyFileExists, readKeyFile } from "../../keys/key-file";
import { deleteStoredKey } from "../../keys/store";
import { loadProviders } from "../../registry/load";
import { BadArgumentsError } from "../../util/errors";
import {
  type DetectedInstallPrefix,
  detectInstallPrefix,
  runCommandCapture,
} from "./install-utils";

export interface UninstallOptions {
  yes?: boolean;
  purge?: boolean;
  keepData?: boolean;
}

export interface UninstallResult {
  uninstalled: boolean;
  purged: boolean;
  cancelled: boolean;
  prefix: string;
}

export interface UninstallDeps {
  isTty?: boolean;
  confirmFn?: (options: { message: string; initialValue?: boolean }) => Promise<boolean | symbol>;
  isCancel?: (value: unknown) => boolean;
  detectPrefix?: () => DetectedInstallPrefix;
  runNpmUninstall?: (prefix: string) => Promise<void>;
  deleteKey?: (providerId: string) => Promise<{ keychain: boolean; file: boolean }>;
  homeDir?: () => string;
  log?: (line: string) => void;
}

async function defaultRunNpmUninstall(prefix: string): Promise<void> {
  await runCommandCapture("npm", ["uninstall", "--global", "--prefix", prefix, "freerouter"]);
}

async function collectProviderIds(): Promise<string[]> {
  const ids = new Set<string>();
  try {
    const { providers } = await loadProviders();
    for (const provider of providers) {
      ids.add(provider.id);
    }
  } catch {
    // Best effort before removing ~/.freerouter.
  }
  try {
    if (await keyFileExists()) {
      const keys = await readKeyFile();
      for (const id of Object.keys(keys)) {
        ids.add(id);
      }
    }
  } catch {
    // Ignore malformed key files during purge.
  }
  return [...ids];
}

export async function runUninstall(
  options: UninstallOptions = {},
  deps: UninstallDeps = {},
): Promise<UninstallResult> {
  if (options.purge && options.keepData) {
    throw new BadArgumentsError("Cannot combine --purge and --keep-data.");
  }

  const isTty = deps.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!options.yes && !isTty) {
    throw new BadArgumentsError(
      "`freerouter uninstall` requires an interactive terminal (TTY), or pass `--yes`.",
    );
  }

  const confirmFn = deps.confirmFn ?? ((opts) => clack.confirm(opts));
  const isCancel = deps.isCancel ?? ((value) => clack.isCancel(value));
  const detectPrefix = deps.detectPrefix ?? detectInstallPrefix;
  const runNpmUninstall = deps.runNpmUninstall ?? defaultRunNpmUninstall;
  const deleteKey = deps.deleteKey ?? deleteStoredKey;
  const homeDir = (deps.homeDir ?? freerouterHome)();
  const log = deps.log ?? console.log;

  const { prefix, installedInPrefix } = detectPrefix();

  if (!options.yes) {
    const confirmed = await confirmFn({
      message: installedInPrefix
        ? `Uninstall FreeRouter CLI from ${prefix}?`
        : `No global FreeRouter package found under ${prefix}. Continue?`,
      initialValue: false,
    });
    if (isCancel(confirmed) || !confirmed) {
      log("Uninstall cancelled.");
      return { uninstalled: false, purged: false, cancelled: true, prefix };
    }
  }

  let purge = Boolean(options.purge);
  if (!options.yes && !options.purge && !options.keepData) {
    const deleteData = await confirmFn({
      message: `Also delete local FreeRouter data (${homeDir}) and stored provider keys?`,
      initialValue: false,
    });
    if (isCancel(deleteData)) {
      log("Uninstall cancelled.");
      return { uninstalled: false, purged: false, cancelled: true, prefix };
    }
    purge = Boolean(deleteData);
  }

  const providerIds = purge ? await collectProviderIds() : [];

  if (installedInPrefix) {
    await runNpmUninstall(prefix);
  }

  if (purge) {
    for (const providerId of providerIds) {
      try {
        await deleteKey(providerId);
      } catch {
        // Best-effort OS keychain cleanup before removing FREEROUTER_HOME.
      }
    }
    await rm(homeDir, { recursive: true, force: true });
  }

  if (installedInPrefix) {
    log(`Uninstalled FreeRouter CLI from ${prefix}.`);
  } else {
    log(`No global FreeRouter package was found under ${prefix}.`);
  }
  if (purge) {
    log(`Removed local data at ${homeDir} and cleared stored provider keys.`);
  } else {
    log(`Kept local data at ${homeDir}.`);
  }
  log(
    "If you added ~/.local/bin to your shell PATH solely for FreeRouter, remove that line from your shell config. Stop `freerouter start` if it is running.",
  );

  return {
    uninstalled: installedInPrefix,
    purged: purge,
    cancelled: false,
    prefix,
  };
}

export function uninstallCommand(): Command {
  return new Command("uninstall")
    .description("Uninstall the FreeRouter CLI and optionally remove local data")
    .option("-y, --yes", "skip confirmation prompts (keeps ~/.freerouter unless --purge is set)")
    .option("--purge", "also remove ~/.freerouter and stored provider keys")
    .option("--keep-data", "keep ~/.freerouter and stored provider keys")
    .action(async (options: UninstallOptions) => {
      await runUninstall(options);
    });
}
