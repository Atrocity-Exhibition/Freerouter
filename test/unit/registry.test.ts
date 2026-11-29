import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadProviderSources, loadProviders } from "../../src/registry/load";
import {
  deleteUserProviderFiles,
  listUserProviderIds,
  validateNewProviderId,
  writeUserProvider,
} from "../../src/registry/user-providers";

let root: string;
let shippedDir: string;
let userDir: string;

const providerYaml = (id: string, name: string) => `
id: ${id}
name: ${name}
base_url: https://example.com/v1
api_style: openai
auth: { type: bearer }
free_rule: { type: suffix, value: ":free" }
`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "freerouter-registry-"));
  shippedDir = join(root, "shipped");
  userDir = join(root, "user");
  await Promise.all([
    import("node:fs/promises").then(({ mkdir }) => mkdir(shippedDir, { recursive: true })),
    import("node:fs/promises").then(({ mkdir }) => mkdir(userDir, { recursive: true })),
  ]);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("loadProviders", () => {
  it("loads shipped provider files", async () => {
    await writeFile(join(shippedDir, "alpha.yaml"), providerYaml("alpha", "Alpha"));
    const { providers, warnings } = await loadProviders({ shippedDir, userDir });

    expect(warnings).toEqual([]);
    expect(providers.map((provider) => provider.id)).toEqual(["alpha"]);
  });

  it("lets user files override shipped files with the same id", async () => {
    await writeFile(join(shippedDir, "alpha.yaml"), providerYaml("alpha", "Shipped Alpha"));
    await writeFile(join(userDir, "alpha.yaml"), providerYaml("alpha", "User Alpha"));

    const { providers } = await loadProviders({ shippedDir, userDir });
    expect(providers).toHaveLength(1);
    expect(providers[0]?.name).toBe("User Alpha");
  });

  it("skips malformed files with a warning", async () => {
    await writeFile(join(shippedDir, "alpha.yaml"), providerYaml("alpha", "Alpha"));
    await writeFile(join(shippedDir, "broken.yaml"), "id: broken\nname: [unterminated");

    const { providers, warnings } = await loadProviders({ shippedDir, userDir });
    expect(providers.map((provider) => provider.id)).toEqual(["alpha"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("broken.yaml");
  });

  it("writes a user provider YAML atomically and lists its id", async () => {
    const filePath = await writeUserProvider(
      {
        id: "mycustom",
        name: "My Custom",
        base_url: "https://custom.example.com/v1",
        api_style: "openai",
        auth: { type: "bearer" },
        models_endpoint: "/models",
        free_rule: { type: "price_zero" },
        key_env: "MYCUSTOM_API_KEY",
      },
      userDir,
    );

    const info = await stat(filePath);
    expect(info.mode & 0o777).toBe(0o600);
    expect((await readdir(userDir)).some((entry) => entry.includes(".tmp"))).toBe(false);

    const { providers } = await loadProviders({ shippedDir, userDir });
    expect(providers.map((p) => p.id)).toEqual(["mycustom"]);
    await expect(listUserProviderIds(userDir)).resolves.toEqual(new Set(["mycustom"]));
  });

  it("rejects reserved provider ids free and freerouter", async () => {
    for (const id of ["free", "freerouter"]) {
      await expect(
        writeUserProvider(
          {
            id,
            name: "Reserved",
            base_url: "https://custom.example.com/v1",
            api_style: "openai",
            auth: { type: "bearer" },
            models_endpoint: "/models",
            free_rule: { type: "price_zero" },
          },
          userDir,
        ),
      ).rejects.toThrow(/reserved/i);
    }
  });

  it("validates new provider ids and rejects reserved namespaces", () => {
    expect(validateNewProviderId("my-custom_1")).toBeUndefined();
    expect(validateNewProviderId("free")).toMatch(/reserved/i);
    expect(validateNewProviderId("freerouter")).toMatch(/reserved/i);
    expect(validateNewProviderId("Bad Id")).toBeDefined();
  });

  it("reports shippedIds and userIds accurately in loadProviderSources", async () => {
    await writeFile(join(shippedDir, "alpha.yaml"), providerYaml("alpha", "Shipped Alpha"));
    await writeFile(join(userDir, "alpha.yaml"), providerYaml("alpha", "User Alpha"));
    await writeFile(join(userDir, "custom.yaml"), providerYaml("custom", "Custom"));

    const sources = await loadProviderSources({ shippedDir, userDir });
    expect(sources.shippedIds).toEqual(new Set(["alpha"]));
    expect(sources.userIds).toEqual(new Set(["alpha", "custom"]));
    expect(sources.providers.find((p) => p.id === "alpha")?.name).toBe("User Alpha");
  });

  it("removes user provider YAML files matching parsed id regardless of filename and warns on malformed files", async () => {
    await writeFile(join(userDir, "custom-name.yml"), providerYaml("alpha", "Custom Alpha"));
    await writeFile(join(userDir, "beta.yaml"), providerYaml("beta", "Beta"));
    await writeFile(join(userDir, "broken.yaml"), "id: [unterminated");

    const { deleted, warnings } = await deleteUserProviderFiles("alpha", userDir);
    expect(deleted).toEqual([join(userDir, "custom-name.yml")]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("broken.yaml");
    expect((await readdir(userDir)).sort()).toEqual(["beta.yaml", "broken.yaml"]);
  });

  it("parses optional description, extended limits, and caveats (string or list)", async () => {
    await writeFile(
      join(shippedDir, "alpha.yaml"),
      `${providerYaml("alpha", "Alpha")}
description: Free models with rate limits.
limits:
  requests_per_second: 1
  requests_per_minute: 30
  requests_per_day: 1000
  tokens_per_day: 450000
  note: 1 req/sec burst cap
  tight_daily_quota: true
caveats: Single string caveat.
`,
    );
    await writeFile(
      join(shippedDir, "beta.yaml"),
      `${providerYaml("beta", "Beta")}
caveats:
  - First caveat.
  - Second caveat.
`,
    );

    const { providers, warnings } = await loadProviders({ shippedDir, userDir });
    expect(warnings).toEqual([]);
    const alpha = providers.find((p) => p.id === "alpha");
    expect(alpha?.description).toBe("Free models with rate limits.");
    expect(alpha?.limits).toEqual({
      requests_per_second: 1,
      requests_per_minute: 30,
      requests_per_day: 1000,
      tokens_per_day: 450000,
      note: "1 req/sec burst cap",
      tight_daily_quota: true,
    });
    expect(alpha?.caveats).toEqual(["Single string caveat."]);
    expect(providers.find((p) => p.id === "beta")?.caveats).toEqual([
      "First caveat.",
      "Second caveat.",
    ]);
  });
});
