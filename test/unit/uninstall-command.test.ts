import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runUninstall } from "../../src/cli/commands/uninstall";
import { readStoredKeys, setStoredKey } from "../../src/keys/store";
import { BadArgumentsError } from "../../src/util/errors";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-uninstall-"));
  process.env.FREEROUTER_HOME = home;
  process.env.FREEROUTER_KEY_STORE = "file";
  await writeFile(join(home, "config.yaml"), "port: 8787\n");
  await setStoredKey("openrouter", "sk-test-1234");
});

afterEach(async () => {
  delete process.env.FREEROUTER_HOME;
  delete process.env.FREEROUTER_KEY_STORE;
  await rm(home, { recursive: true, force: true });
});

describe("uninstall command", () => {
  it("requires a TTY unless --yes is passed", async () => {
    await expect(runUninstall({}, { isTty: false })).rejects.toBeInstanceOf(BadArgumentsError);
    expect(existsSync(home)).toBe(true);
  });

  it("rejects conflicting --purge and --keep-data flags", async () => {
    await expect(
      runUninstall({ yes: true, purge: true, keepData: true }, { isTty: false }),
    ).rejects.toBeInstanceOf(BadArgumentsError);
  });

  it("asks interactively and keeps ~/.freerouter when user declines data deletion", async () => {
    const runNpmUninstall = vi.fn(async () => {});
    const confirmFn = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true) // uninstall CLI
      .mockResolvedValueOnce(false); // keep data
    const logs: string[] = [];

    const result = await runUninstall(
      {},
      {
        isTty: true,
        confirmFn,
        detectPrefix: () => ({
          prefix: "/home/user/.local",
          installedInPrefix: true,
          source: "argv",
        }),
        runNpmUninstall,
        log: (line) => logs.push(line),
      },
    );

    expect(result).toEqual({
      uninstalled: true,
      purged: false,
      cancelled: false,
      prefix: "/home/user/.local",
    });
    expect(runNpmUninstall).toHaveBeenCalledWith("/home/user/.local");
    expect(existsSync(home)).toBe(true);
    expect((await readStoredKeys(["openrouter"])).get("openrouter")?.key).toBe("sk-test-1234");
    expect(logs.some((line) => line.includes(home))).toBe(true);
  });

  it("cancels cleanly without uninstalling or deleting data", async () => {
    const runNpmUninstall = vi.fn(async () => {});
    const confirmFn = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false);

    const result = await runUninstall(
      {},
      {
        isTty: true,
        confirmFn,
        detectPrefix: () => ({
          prefix: "/home/user/.local",
          installedInPrefix: true,
          source: "argv",
        }),
        runNpmUninstall,
        log: () => {},
      },
    );

    expect(result.cancelled).toBe(true);
    expect(result.uninstalled).toBe(false);
    expect(runNpmUninstall).not.toHaveBeenCalled();
    expect(existsSync(home)).toBe(true);
  });

  it("deletes ~/.freerouter and stored keys when user confirms purge", async () => {
    const runNpmUninstall = vi.fn(async () => {});
    const deleteKey = vi.fn(async () => ({ keychain: true, file: true }));
    const confirmFn = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true) // uninstall CLI
      .mockResolvedValueOnce(true); // purge data

    const result = await runUninstall(
      {},
      {
        isTty: true,
        confirmFn,
        detectPrefix: () => ({
          prefix: "/home/user/.local",
          installedInPrefix: true,
          source: "argv",
        }),
        runNpmUninstall,
        deleteKey,
        log: () => {},
      },
    );

    expect(result).toEqual({
      uninstalled: true,
      purged: true,
      cancelled: false,
      prefix: "/home/user/.local",
    });
    expect(runNpmUninstall).toHaveBeenCalledWith("/home/user/.local");
    expect(deleteKey).toHaveBeenCalledWith("openrouter");
    expect(existsSync(home)).toBe(false);
  });

  it("supports non-interactive --yes (keep data) and --yes --purge", async () => {
    const runNpmUninstall = vi.fn(async () => {});

    const keepResult = await runUninstall(
      { yes: true },
      {
        isTty: false,
        detectPrefix: () => ({
          prefix: "/home/user/.local",
          installedInPrefix: true,
          source: "argv",
        }),
        runNpmUninstall,
        log: () => {},
      },
    );
    expect(keepResult.uninstalled).toBe(true);
    expect(keepResult.purged).toBe(false);
    expect(existsSync(home)).toBe(true);

    const purgeResult = await runUninstall(
      { yes: true, purge: true },
      {
        isTty: false,
        detectPrefix: () => ({
          prefix: "/home/user/.local",
          installedInPrefix: true,
          source: "argv",
        }),
        runNpmUninstall,
        log: () => {},
      },
    );
    expect(purgeResult.uninstalled).toBe(true);
    expect(purgeResult.purged).toBe(true);
    expect(existsSync(home)).toBe(false);
  });
});
