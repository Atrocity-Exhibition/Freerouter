import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testCommand } from "../../src/cli/commands/test";
import { writeConfig } from "../../src/config/load";
import { createDefaultConfig } from "../../src/config/schema";
import { writeUserProvider } from "../../src/registry/user-providers";
import { openDatabase } from "../../src/store/db";
import { upsertModels } from "../../src/store/models";
import { type MockServer, startMockServer } from "../mock-upstream";

let home: string;
let server: MockServer | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "freerouter-test-cmd-"));
  process.env.FREEROUTER_HOME = home;
  process.env.FREEROUTER_KEY_STORE = "file";
  process.env.MOCK_TEST_KEY = "sk-mock-test";
  await writeConfig(createDefaultConfig());
});

afterEach(async () => {
  if (server) {
    await server.close();
    server = undefined;
  }
  delete process.env.FREEROUTER_HOME;
  delete process.env.FREEROUTER_KEY_STORE;
  delete process.env.MOCK_TEST_KEY;
  await rm(home, { recursive: true, force: true });
});

describe("freerouter test command", () => {
  it("reports the full upstream HTTP error body without truncation", async () => {
    const longErrorBody = JSON.stringify({
      detail:
        "This model is outside the free plan's price band ($2.00 per 1M output tokens at the provider). ".repeat(
          5,
        ),
    });
    server = await startMockServer((_req, res) => {
      res.writeHead(402, { "content-type": "application/json" });
      res.end(longErrorBody);
    });

    await writeUserProvider({
      id: "mocktest",
      name: "Mock Test",
      base_url: `${server.url}/v1`,
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
      key_env: "MOCK_TEST_KEY",
    });

    const db = openDatabase();
    upsertModels(
      db,
      "mocktest",
      [{ id: "r1:free", contextLength: 8192, supportsTools: true }],
      "2026-11-29T00:00:00Z",
    );
    db.close();

    await expect(testCommand().parseAsync(["node", "test", "mocktest/r1:free"])).rejects.toThrow(
      `Provider returned HTTP 402: ${longErrorBody}`,
    );
  });
});
