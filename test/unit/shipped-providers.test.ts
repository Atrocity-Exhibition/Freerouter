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
      "agnes",
      "apinex",
      "bazaarlink",
      "blaze",
      "electronhub",
      "gemini",
      "groq",
      "inferbase",
      "mistral",
      "nvidia",
      "openrouter",
      "unorouter",
      "zai",
    ]);
    expect(providers.find((provider) => provider.id === "agnes")?.free_rule).toEqual({
      type: "prefix",
      value: "agnes-",
    });
    expect(providers.find((provider) => provider.id === "openrouter")?.free_rule).toEqual({
      type: "suffix",
      value: ":free",
    });
    expect(providers.find((provider) => provider.id === "gemini")?.free_rule.type).toBe(
      "allowlist",
    );
    expect(providers.find((provider) => provider.id === "groq")?.free_rule.type).toBe("allowlist");
    expect(providers.find((provider) => provider.id === "inferbase")?.free_rule.type).toBe(
      "allowlist",
    );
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

    for (const provider of providers) {
      expect(provider.description).toBeTruthy();
    }
    expect(providers.find((p) => p.id === "apinex")?.caveats?.[0]).toContain("$5");
    expect(providers.find((p) => p.id === "electronhub")?.limits?.tight_daily_quota).toBe(true);
    expect(providers.find((p) => p.id === "inferbase")?.limits?.tight_daily_quota).toBe(true);
    expect(providers.find((p) => p.id === "gemini")?.caveats?.[0]).toContain("training");
  });
});
