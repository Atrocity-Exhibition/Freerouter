import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDefaultConfig } from "../../src/config/schema";
import {
  defaultRoutesPath,
  mergeRoutes,
  readRoutesFile,
  resolveUserPath,
  routesSnapshot,
  writeRoutesFile,
} from "../../src/setup/routes-io";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "freerouter-routes-io-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("routes-io", () => {
  it("snapshots chain, strategies, and routes without sharing arrays", () => {
    const config = {
      ...createDefaultConfig(),
      chain: ["alpha/m1:free"],
      auto_disabled: ["alpha/m0:free"],
      auto_strategy: "round-robin" as const,
      routes: { coding: ["beta/m2:free"] },
      route_strategies: { coding: "context-optimized" as const },
    };

    const snapshot = routesSnapshot(config);
    expect(snapshot).toEqual({
      auto: ["alpha/m1:free"],
      auto_disabled: ["alpha/m0:free"],
      auto_strategy: "round-robin",
      routes: { coding: ["beta/m2:free"] },
      route_strategies: { coding: "context-optimized" },
    });

    snapshot.auto.push("alpha/m3:free");
    snapshot.auto_disabled.push("alpha/m9:free");
    snapshot.routes.coding?.push("beta/m4:free");
    snapshot.route_strategies.coding = "random";
    expect(config.chain).toEqual(["alpha/m1:free"]);
    expect(config.auto_disabled).toEqual(["alpha/m0:free"]);
    expect(config.routes.coding).toEqual(["beta/m2:free"]);
    expect(config.route_strategies.coding).toBe("context-optimized");
  });

  it("writes and reads a routes file round trip", async () => {
    const path = join(dir, "nested", "routes.json");
    const snapshot = {
      auto: ["alpha/m1:free"],
      auto_disabled: ["alpha/m0:free"],
      auto_strategy: "lkgp" as const,
      routes: { coding: ["beta/m2:free"] },
      route_strategies: { coding: "least-used" as const },
    };

    await writeRoutesFile(path, snapshot);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(snapshot);
    expect(await readRoutesFile(path)).toEqual(snapshot);
  });

  it("rejects a missing file, invalid JSON, and an invalid schema", async () => {
    await expect(readRoutesFile(join(dir, "missing.json"))).rejects.toThrow("not found");

    const badJson = join(dir, "bad.json");
    await writeFile(badJson, "{not json", "utf8");
    await expect(readRoutesFile(badJson)).rejects.toThrow("not valid JSON");

    const badSchema = join(dir, "bad-schema.json");
    await writeFile(badSchema, JSON.stringify({ auto: "nope" }), "utf8");
    await expect(readRoutesFile(badSchema)).rejects.toThrow("is invalid");
  });

  it("merges imported routes and strategies by name and replaces auto only when present", () => {
    const config = {
      ...createDefaultConfig(),
      chain: ["alpha/m1:free"],
      auto_disabled: ["alpha/m0:free"],
      auto_strategy: "priority" as const,
      routes: { coding: ["beta/m2:free"], chat: ["beta/m3:free"] },
      route_strategies: { coding: "priority" as const, chat: "fill-first" as const },
    };

    const merged = mergeRoutes(config, {
      auto: ["gamma/m4:free"],
      auto_disabled: ["gamma/m0:free"],
      auto_strategy: "auto",
      routes: { coding: ["gamma/m5:free"], new: ["gamma/m6:free"] },
      route_strategies: { coding: "context-optimized", new: "p2c" },
    });

    expect(merged).toEqual({
      auto: ["gamma/m4:free"],
      auto_disabled: ["gamma/m0:free"],
      auto_strategy: "auto",
      routes: {
        coding: ["gamma/m5:free"],
        chat: ["beta/m3:free"],
        new: ["gamma/m6:free"],
      },
      route_strategies: {
        coding: "context-optimized",
        chat: "fill-first",
        new: "p2c",
      },
    });

    const routesOnly = mergeRoutes(config, { routes: { new: ["gamma/m6:free"] } });
    expect(routesOnly.auto).toEqual(["alpha/m1:free"]);
    expect(routesOnly.auto_disabled).toEqual(["alpha/m0:free"]);
    expect(routesOnly.auto_strategy).toBe("priority");
    expect(routesOnly.routes.chat).toEqual(["beta/m3:free"]);
    expect(routesOnly.route_strategies.chat).toBe("fill-first");
  });

  it("resolves the default path and user paths", () => {
    expect(defaultRoutesPath().endsWith(join(".freerouter", "routes.json"))).toBe(true);
    expect(resolveUserPath("~/routes.json")).toBe(join(homedir(), "routes.json"));
    expect(resolveUserPath("  relative.json  ")).toBe("relative.json");
  });
});
