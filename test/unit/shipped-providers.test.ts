import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadProviders } from "../../src/registry/load";

let userDir: string;

beforeEach(async () => {
  userDir = await mkdtemp(join(tmpdir(), "freerouter-shipped-"));
});

afterEach(async () => {
  await rm(userDir, { recursive: true, force: true });
});

describe("shipped providers", () => {
  it("loads every shipped provider file", async () => {
    const { providers, warnings } = await loadProviders({
      shippedDir: join(process.cwd(), "providers"),
      userDir,
    });

    expect(warnings).toEqual([]);
    expect(providers.map((provider) => provider.id)).toEqual([
      "apinex",
      "bazaarlink",
      "blaze",
      "electronhub",
      "unorouter",
    ]);
    expect(providers.find((provider) => provider.id === "apinex")?.free_rule).toEqual({
      type: "prefix",
      value: "free/",
    });
    expect(providers.find((provider) => provider.id === "bazaarlink")?.free_rule).toEqual({
      type: "suffix",
      value: ":free",
    });
    expect(providers.find((provider) => provider.id === "blaze")?.free_rule).toEqual({
      type: "prefix",
      value: "free/",
    });
    expect(providers.find((provider) => provider.id === "electronhub")?.free_rule).toEqual({
      type: "suffix",
      value: ":free",
    });
  });
});
