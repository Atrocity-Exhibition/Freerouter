import { Command } from "commander";
import { errorMessage, FreerouterError, ProviderUnreachableError } from "../../util/errors";
import { VERSION } from "../../version";
import {
  compareSemver,
  type DetectedInstallPrefix,
  detectInstallPrefix,
  parseInstallerArchiveVersion,
  runCommandCapture,
} from "./install-utils";

export const INSTALL_SCRIPT_URL =
  "https://raw.githubusercontent.com/Atrocity-Exhibition/Freerouter/main/install.sh";
export const PACKAGE_JSON_URL =
  "https://raw.githubusercontent.com/Atrocity-Exhibition/Freerouter/main/package.json";

export interface UpdateOptions {
  check?: boolean;
  force?: boolean;
  json?: boolean;
}

export interface UpdateResult {
  currentVersion: string;
  latestVersion?: string;
  updateAvailable: boolean;
  updated: boolean;
  prefix: string;
}

export interface UpdateDeps {
  currentVersion?: string;
  fetchImpl?: typeof fetch;
  runInstaller?: (script: string, prefix: string, options: { quiet: boolean }) => Promise<void>;
  detectPrefix?: () => DetectedInstallPrefix;
  log?: (line: string) => void;
}

async function fetchText(url: string, fetchImpl: typeof fetch): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new ProviderUnreachableError(`Could not reach GitHub: ${errorMessage(error)}`);
  }
  if (!response.ok) {
    throw new ProviderUnreachableError(`GitHub returned HTTP ${response.status} for ${url}.`);
  }
  return response.text();
}

async function defaultRunInstaller(
  script: string,
  prefix: string,
  options: { quiet: boolean },
): Promise<void> {
  await runCommandCapture("bash", ["-s"], {
    stdin: script,
    env: { ...process.env, FREEROUTER_INSTALL_PREFIX: prefix },
    inheritOutput: !options.quiet,
  });
}

export async function runUpdate(
  options: UpdateOptions = {},
  deps: UpdateDeps = {},
): Promise<UpdateResult> {
  const currentVersion = deps.currentVersion ?? VERSION;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const runInstaller = deps.runInstaller ?? defaultRunInstaller;
  const detectPrefix = deps.detectPrefix ?? detectInstallPrefix;
  const log = deps.log ?? console.log;
  const { prefix } = detectPrefix();

  const script = await fetchText(INSTALL_SCRIPT_URL, fetchImpl);
  let latestVersion = parseInstallerArchiveVersion(script);
  if (!latestVersion) {
    try {
      const pkgText = await fetchText(PACKAGE_JSON_URL, fetchImpl);
      const parsed = JSON.parse(pkgText) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        latestVersion = parsed.version.trim();
      }
    } catch {
      // Fall back to undefined below if package.json cannot be parsed.
    }
  }

  if (!latestVersion && !options.force) {
    throw new FreerouterError("Could not determine the latest FreeRouter version from GitHub.");
  }

  const updateAvailable = latestVersion ? compareSemver(currentVersion, latestVersion) < 0 : true;

  if (options.check) {
    if (options.json) {
      log(
        JSON.stringify(
          {
            current_version: currentVersion,
            latest_version: latestVersion ?? null,
            update_available: updateAvailable,
            prefix,
          },
          null,
          2,
        ),
      );
    } else if (updateAvailable && latestVersion) {
      log(
        `Update available: v${currentVersion} -> v${latestVersion}\nRun \`freerouter update\` to install.`,
      );
    } else {
      log(`FreeRouter v${currentVersion} is already up to date.`);
    }
    return {
      currentVersion,
      latestVersion,
      updateAvailable,
      updated: false,
      prefix,
    };
  }

  if (!updateAvailable && !options.force) {
    if (options.json) {
      log(
        JSON.stringify(
          {
            updated: false,
            current_version: currentVersion,
            latest_version: latestVersion ?? null,
            prefix,
          },
          null,
          2,
        ),
      );
    } else {
      log(`FreeRouter v${currentVersion} is already up to date. Pass --force to reinstall.`);
    }
    return {
      currentVersion,
      latestVersion,
      updateAvailable: false,
      updated: false,
      prefix,
    };
  }

  await runInstaller(script, prefix, { quiet: Boolean(options.json) });

  if (options.json) {
    log(
      JSON.stringify(
        {
          updated: true,
          current_version: currentVersion,
          latest_version: latestVersion ?? null,
          prefix,
        },
        null,
        2,
      ),
    );
  } else {
    log(
      latestVersion
        ? `Updated FreeRouter to v${latestVersion} under ${prefix}.\nRestart \`freerouter start\` if it is running.`
        : `Reinstalled FreeRouter under ${prefix}.\nRestart \`freerouter start\` if it is running.`,
    );
  }

  return {
    currentVersion,
    latestVersion,
    updateAvailable,
    updated: true,
    prefix,
  };
}

export function updateCommand(): Command {
  return new Command("update")
    .description("Update FreeRouter to the latest release")
    .option("--check", "check for updates without installing")
    .option("--force", "reinstall even if already on the latest version")
    .option("--json", "print machine-readable output")
    .action(async (options: UpdateOptions) => {
      await runUpdate(options);
    });
}
