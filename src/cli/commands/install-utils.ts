import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { FreerouterError } from "../../util/errors";

export interface DetectedInstallPrefix {
  prefix: string;
  installedInPrefix: boolean;
  source: "env" | "argv" | "default";
}

export function hasPackageInPrefix(prefix: string): boolean {
  return (
    existsSync(join(prefix, "lib", "node_modules", "freerouter")) ||
    existsSync(join(prefix, "node_modules", "freerouter"))
  );
}

export function detectInstallPrefix(
  options: { argv1?: string; homeDir?: string; envPrefix?: string } = {},
): DetectedInstallPrefix {
  const envPrefix = (options.envPrefix ?? process.env.FREEROUTER_INSTALL_PREFIX)?.trim();
  if (envPrefix) {
    return {
      prefix: envPrefix,
      installedInPrefix: hasPackageInPrefix(envPrefix),
      source: "env",
    };
  }

  const argv1 = options.argv1 ?? process.argv[1];
  if (argv1) {
    let resolved = argv1;
    try {
      resolved = realpathSync(argv1);
    } catch {
      resolved = resolve(argv1);
    }
    const normalized = resolved.replaceAll("\\", "/");
    for (const marker of ["/lib/node_modules/freerouter/", "/node_modules/freerouter/"]) {
      const idx = normalized.indexOf(marker);
      if (idx > 0) {
        const prefix = resolved.slice(0, idx);
        return {
          prefix,
          installedInPrefix: true,
          source: "argv",
        };
      }
    }
  }

  const defaultPrefix = join(options.homeDir ?? homedir(), ".local");
  return {
    prefix: defaultPrefix,
    installedInPrefix: hasPackageInPrefix(defaultPrefix),
    source: "default",
  };
}

export function parseInstallerArchiveVersion(script: string): string | undefined {
  const match = script.match(
    /^REPO_ARCHIVE=.*\/refs\/tags\/v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\.tar\.gz/m,
  );
  return match?.[1];
}

export function compareSemver(a: string, b: string): number {
  const parse = (input: string) => {
    const clean = input.trim().replace(/^[vV]/, "");
    const [core = "0.0.0", pre] = clean.split("-", 2);
    const nums = core.split(".").map((part) => Number.parseInt(part, 10) || 0);
    return {
      major: nums[0] ?? 0,
      minor: nums[1] ?? 0,
      patch: nums[2] ?? 0,
      pre,
    };
  };

  const left = parse(a);
  const right = parse(b);
  for (const [l, r] of [
    [left.major, right.major],
    [left.minor, right.minor],
    [left.patch, right.patch],
  ] as const) {
    if (l < r) return -1;
    if (l > r) return 1;
  }

  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre.localeCompare(right.pre);
}

export async function runCommandCapture(
  command: string,
  args: string[],
  options: {
    stdin?: string;
    env?: NodeJS.ProcessEnv;
    inheritOutput?: boolean;
  } = {},
): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      env: options.env ?? process.env,
      stdio: [
        options.stdin !== undefined ? "pipe" : "ignore",
        options.inheritOutput ? "inherit" : "pipe",
        options.inheritOutput ? "inherit" : "pipe",
      ],
    });

    const stderrChunks: Buffer[] = [];
    if (!options.inheritOutput) {
      child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    }

    child.on("error", (error) => {
      rejectPromise(
        new FreerouterError(
          `Failed to run \`${command} ${args.join(" ")}\`: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    });

    child.on("close", (code) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      rejectPromise(
        new FreerouterError(
          stderr
            ? `\`${command} ${args.join(" ")}\` exited with code ${code}: ${stderr}`
            : `\`${command} ${args.join(" ")}\` exited with code ${code}.`,
        ),
      );
    });

    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin);
    }
  });
}
