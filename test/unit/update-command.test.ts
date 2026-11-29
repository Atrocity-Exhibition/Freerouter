import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compareSemver,
  detectInstallPrefix,
  parseInstallerArchiveVersion,
} from "../../src/cli/commands/install-utils";
import { runUpdate } from "../../src/cli/commands/update";
import { ProviderUnreachableError } from "../../src/util/errors";

const SAMPLE_INSTALLER = `#!/usr/bin/env bash
REPO_ARCHIVE="https://github.com/Atrocity-Exhibition/Freerouter/archive/refs/tags/v1.2.0.tar.gz"
echo "installing"
`;

let tempDir: string | undefined;

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
  delete process.env.FREEROUTER_INSTALL_PREFIX;
});

describe("install-utils", () => {
  it("compares semantic versions", () => {
    expect(compareSemver("1.1.1", "1.2.0")).toBeLessThan(0);
    expect(compareSemver("v1.2.0", "1.2.0")).toBe(0);
    expect(compareSemver("1.10.0", "1.2.0")).toBeGreaterThan(0);
    expect(compareSemver("2.0.0", "1.9.9")).toBeGreaterThan(0);
  });

  it("extracts version tags from install.sh REPO_ARCHIVE", () => {
    expect(parseInstallerArchiveVersion(SAMPLE_INSTALLER)).toBe("1.2.0");
    expect(
      parseInstallerArchiveVersion("REPO_ARCHIVE=https://example.com/main.tar.gz"),
    ).toBeUndefined();
  });

  it("detects npm prefix from argv1 inside node_modules/freerouter", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "freerouter-prefix-"));
    const cliFile = join(tempDir, "lib", "node_modules", "freerouter", "dist", "cli.js");
    await mkdir(join(tempDir, "lib", "node_modules", "freerouter", "dist"), { recursive: true });

    const detected = detectInstallPrefix({ argv1: cliFile, homeDir: "/home/tester" });
    expect(detected).toEqual({
      prefix: tempDir,
      installedInPrefix: true,
      source: "argv",
    });
  });

  it("falls back to ~/.local when running from a source checkout", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "freerouter-home-"));
    const localPrefix = join(tempDir, ".local");
    await mkdir(join(localPrefix, "lib", "node_modules", "freerouter"), { recursive: true });

    const detected = detectInstallPrefix({
      argv1: "/repo/src/cli/index.ts",
      homeDir: tempDir,
    });
    expect(detected).toEqual({
      prefix: localPrefix,
      installedInPrefix: true,
      source: "default",
    });
  });
});

describe("update command", () => {
  it("reports available update on --check without running the installer", async () => {
    const logs: string[] = [];
    const runInstaller = vi.fn();

    const result = await runUpdate(
      { check: true, json: true },
      {
        currentVersion: "1.1.1",
        fetchImpl: async () => new Response(SAMPLE_INSTALLER, { status: 200 }),
        runInstaller,
        detectPrefix: () => ({
          prefix: "/home/user/.local",
          installedInPrefix: true,
          source: "argv",
        }),
        log: (line) => logs.push(line),
      },
    );

    expect(runInstaller).not.toHaveBeenCalled();
    expect(result).toEqual({
      currentVersion: "1.1.1",
      latestVersion: "1.2.0",
      updateAvailable: true,
      updated: false,
      prefix: "/home/user/.local",
    });
    expect(JSON.parse(logs[0] ?? "{}")).toEqual({
      current_version: "1.1.1",
      latest_version: "1.2.0",
      update_available: true,
      prefix: "/home/user/.local",
    });
  });

  it("skips installing when already up to date unless --force is passed", async () => {
    const logs: string[] = [];
    const runInstaller = vi.fn();

    const upToDate = await runUpdate(
      {},
      {
        currentVersion: "1.2.0",
        fetchImpl: async () => new Response(SAMPLE_INSTALLER, { status: 200 }),
        runInstaller,
        detectPrefix: () => ({
          prefix: "/home/user/.local",
          installedInPrefix: true,
          source: "argv",
        }),
        log: (line) => logs.push(line),
      },
    );
    expect(upToDate.updated).toBe(false);
    expect(runInstaller).not.toHaveBeenCalled();
    expect(logs[0]).toContain("already up to date");

    const forced = await runUpdate(
      { force: true },
      {
        currentVersion: "1.2.0",
        fetchImpl: async () => new Response(SAMPLE_INSTALLER, { status: 200 }),
        runInstaller,
        detectPrefix: () => ({ prefix: "/custom/prefix", installedInPrefix: true, source: "argv" }),
        log: (line) => logs.push(line),
      },
    );
    expect(forced.updated).toBe(true);
    expect(runInstaller).toHaveBeenCalledWith(SAMPLE_INSTALLER, "/custom/prefix", { quiet: false });
  });

  it("throws exit code 4 when GitHub cannot be reached", async () => {
    await expect(
      runUpdate(
        { check: true },
        {
          currentVersion: "1.1.1",
          fetchImpl: async () => {
            throw new Error("network down");
          },
          detectPrefix: () => ({
            prefix: "/home/user/.local",
            installedInPrefix: true,
            source: "argv",
          }),
        },
      ),
    ).rejects.toBeInstanceOf(ProviderUnreachableError);
  });
});
