import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadProviders } from "../../src/registry/load";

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
});
