import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initConfig, loadConfig, writeConfig } from "../../src/config/load";
import { configSchema, createDefaultConfig } from "../../src/config/schema";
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

  it("defaults disabled lists and routes when loading older config files", async () => {
    await writeFile(
      join(home, "config.yaml"),
      [
        "port: 8787",
        "bind: 127.0.0.1",
        "gateway_token: fr_legacy_token",
        "chain: []",
        "sync_interval_hours: 6",
        "log_level: info",
        "fallback: false",
        "request_timeout_ms: 60000",
      ].join("\n"),
      "utf8",
    );

    const loaded = await loadConfig();
    expect(loaded.auto_disabled).toEqual([]);
    expect(loaded.disabled_providers).toEqual([]);
    expect(loaded.disabled_models).toEqual([]);
    expect(loaded.routes).toEqual({});
    expect(loaded.usage_retention_days).toBe(90);
  });

  it("rejects invalid route names containing slashes", () => {
    const base = createDefaultConfig();
    expect(() =>
      configSchema.parse({
        ...base,
        routes: { "bad/name": ["mock/chat:free"] },
      }),
    ).toThrow();
  });

  it("writes config atomically with 0600 permissions and persists setup fields", async () => {
    const config = {
      ...createDefaultConfig(),
      disabled_providers: ["groq"],
      disabled_models: ["openrouter/foo:free"],
      routes: { coding: ["mock/chat:free", "mock/backup:free"] },
    };

    await writeConfig(config);

    const loaded = await loadConfig();
    expect(loaded).toEqual(config);

    const info = await stat(join(home, "config.yaml"));
    expect(info.mode & 0o777).toBe(0o600);

    const entries = await readdir(home);
    expect(entries.some((entry) => entry.includes(".tmp"))).toBe(false);
  });
});
