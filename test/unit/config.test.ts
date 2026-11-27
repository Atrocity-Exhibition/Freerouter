import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initConfig, loadConfig } from "../../src/config/load";
import { ConfigNotFoundError } from "../../src/util/errors";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-config-"));
  process.env.FREEROUTER_HOME = home;
});

afterEach(async () => {
  delete process.env.FREEROUTER_HOME;
  await rm(home, { recursive: true, force: true });
});

describe("config", () => {
  it("throws when the config is missing", async () => {
    await expect(loadConfig()).rejects.toBeInstanceOf(ConfigNotFoundError);
  });

  it("creates a config with a gateway token", async () => {
    const { config, created } = await initConfig();
    expect(created).toBe(true);
    expect(config.gateway_token).toMatch(/^fr_/);
    expect(config.port).toBe(8787);
    expect(config.bind).toBe("127.0.0.1");

    const raw = await readFile(join(home, "config.yaml"), "utf8");
    expect(raw).toContain("gateway_token:");
  });

  it("is idempotent and preserves the token", async () => {
    const first = await initConfig();
    const second = await initConfig();

    expect(second.created).toBe(false);
    expect(second.config.gateway_token).toBe(first.config.gateway_token);
  });
});
