import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MODEL_TEST_PROMPT, testSetupModels } from "../../src/cli/commands/setup";
import { createDefaultConfig } from "../../src/config/schema";
import type { Provider } from "../../src/registry/schema";
import {
  createPickerState,
  moveCursor,
  refilter,
  runModelPicker,
  targetModels,
} from "../../src/setup/model-picker";
import { createSetupState, stageProviderKey } from "../../src/setup/state";
import { type MockServer, startMockServer } from "../mock-upstream";

function createTestStreams(rows = 24) {
  const input = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => unknown;
  };
  input.isTTY = true;
  input.setRawMode = () => input;

  const chunks: string[] = [];
  const output = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    rows?: number;
  };
  output.isTTY = true;
  output.rows = rows;
  output.on("data", (chunk) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
  });

  return { input, output, chunks };
}

function sendKeys(
  input: PassThrough,
  keys: Array<string | { key: string; waitMs?: number }>,
  delayMs = 10,
): Promise<void> {
  return new Promise((resolve) => {
    let idx = 0;
    const step = () => {
      if (idx >= keys.length) {
        resolve();
        return;
      }
      const entry = keys[idx];
      idx += 1;
      if (!entry) {
        resolve();
        return;
      }
      const key = typeof entry === "string" ? entry : entry.key;
      const wait = typeof entry === "string" ? delayMs : (entry.waitMs ?? delayMs);
      input.write(key);
      setTimeout(step, wait);
    };
    setTimeout(step, delayMs);
  });
}

let server: MockServer | undefined;

afterEach(async () => {
  if (server) {
    await server.close();
    server = undefined;
  }
});

describe("model picker state helpers", () => {
  it("filters models and clamps cursor movement", () => {
    const state = createPickerState({
      models: ["alpha/a:free", "alpha/b:free", "beta/c:free"],
      disabled: [],
      onTest: async () => [],
    });

    moveCursor(state, 5);
    expect(state.cursor).toBe(2);
    expect(targetModels(state)).toEqual(["beta/c:free"]);

    state.query = "alpha";
    refilter(state);
    expect(state.filtered).toEqual(["alpha/a:free", "alpha/b:free"]);
    expect(state.cursor).toBe(0);

    state.selected.add("beta/c:free");
    state.selected.add("alpha/a:free");
    expect(targetModels(state)).toEqual(["alpha/a:free", "beta/c:free"]);
  });
});

describe("runModelPicker", () => {
  it("supports s search (not /), space multi-select, x disable, d primary, t test, and onChange", async () => {
    const { input, output, chunks } = createTestStreams();
    const onTest = vi.fn(async (models: string[]) =>
      models.map((model) => ({ model, ok: true, message: "ok (12ms): 2", latencyMs: 12 })),
    );
    const changes: Array<{ disabled: string[]; primaryModel?: string }> = [];

    const pickerPromise = runModelPicker({
      models: ["alpha/a:free", "beta/b:free", "beta/c:free"],
      disabled: [],
      onTest,
      onChange: (snapshot) => {
        changes.push(snapshot);
      },
      input,
      output,
      color: false,
    });

    await sendKeys(input, [
      "/", // / should no longer trigger search
      "s", // enter search with s
      "b",
      "e",
      "t",
      "a",
      "\r", // finish search keeping "beta" filter
      " ", // select beta/b:free
      "j", // move to beta/c:free
      " ", // select beta/c:free
      "t", // test selected models
    ]);

    // Give async test callback a tick to finish before pressing x/d/q.
    await new Promise((resolve) => setTimeout(resolve, 30));

    await sendKeys(input, [
      "x", // disable both selected beta models
      "d", // try setting disabled beta/c:free as primary (should block)
      "x", // re-enable selected models
      "d", // set beta/c:free as primary
      "q", // exit picker
    ]);
    const result = await pickerPromise;
    expect(result.cancelled).toBe(false);
    expect(onTest).toHaveBeenCalledWith(["beta/b:free", "beta/c:free"]);
    expect(result.disabled).toEqual([]);
    expect(result.primaryModel).toBe("beta/c:free");
    expect(changes).toEqual([
      { disabled: ["beta/b:free", "beta/c:free"], primaryModel: undefined },
      { disabled: [], primaryModel: undefined },
      { disabled: [], primaryModel: "beta/c:free" },
    ]);
    const rendered = chunks.join("");
    expect(rendered).toContain("↑/↓ move  •  space select  •  s search");
    expect(rendered).toContain("d primary  •  x disable  •  t test  •  enter/q back");
    expect(rendered).not.toContain("s or /");
    expect(rendered).toContain("Cannot set beta/c:free as primary while it is disabled");
  });

  it("clears search with s + escape, sets primary with d, and scrolls viewport", async () => {
    const { input, output, chunks } = createTestStreams(15); // viewport = 5
    const models = Array.from({ length: 8 }, (_, idx) => `prov/model-${idx}:free`);

    const pickerPromise = runModelPicker({
      models,
      disabled: ["prov/model-0:free"],
      primaryModel: "prov/model-0:free",
      onTest: async () => [],
      input,
      output,
      color: false,
    });

    await sendKeys(input, [
      "s", // search with s
      "9", // matches nothing
      "\x7f", // backspace
      "7", // matches prov/model-7:free
      { key: "\x1b", waitMs: 550 }, // escape clears search query and exits search mode (readline 500ms timeout)
      "\x1b[H", // home jumps back to top (prov/model-0:free)
      "j", // cursor -> 1 (prov/model-1:free)
      "d", // set primary -> prov/model-1:free
      "\x1b[B", // down -> 2
      "\x1b[B", // down -> 3
      "\x1b[B", // down -> 4
      "\x1b[B", // down -> 5 (scrolls viewport)
      "\x1b[B", // down -> 6
      "x", // disable prov/model-6:free
      "q", // done
    ]);

    const result = await pickerPromise;
    expect(result).toEqual({
      cancelled: false,
      disabled: ["prov/model-0:free", "prov/model-6:free"],
      primaryModel: "prov/model-1:free",
    });
    const rendered = chunks.join("");
    expect(rendered).toContain("↑ more");
    expect(rendered).toContain("↓ more");
  });

  it("clears primaryModel if the primary model is disabled and cancels on Ctrl+C", async () => {
    const { input, output } = createTestStreams();

    const donePromise = runModelPicker({
      models: ["alpha/a:free"],
      disabled: [],
      primaryModel: "alpha/a:free",
      onTest: async () => [],
      input,
      output,
      color: false,
    });
    await sendKeys(input, ["x", "q"]);
    const doneResult = await donePromise;
    expect(doneResult).toEqual({
      cancelled: false,
      disabled: ["alpha/a:free"],
      primaryModel: undefined,
    });

    const cancelStreams = createTestStreams();
    const cancelPromise = runModelPicker({
      models: ["alpha/a:free"],
      disabled: [],
      onTest: async () => [],
      input: cancelStreams.input,
      output: cancelStreams.output,
      color: false,
    });
    await sendKeys(cancelStreams.input, ["\x03"]);
    const cancelResult = await cancelPromise;
    expect(cancelResult.cancelled).toBe(true);
  });

  it("rejects the picker promise when a persisted change fails", async () => {
    const { input, output } = createTestStreams();
    const pickerPromise = runModelPicker({
      models: ["alpha/a:free"],
      disabled: [],
      onTest: async () => [],
      onChange: async () => {
        throw new Error("disk is full");
      },
      input,
      output,
      color: false,
    });

    const rejection = expect(pickerPromise).rejects.toThrow("disk is full");
    await sendKeys(input, ["x", "q"]);
    await rejection;
  });
});

describe("testSetupModels", () => {
  it("sends the 1+1 prompt using staged keys and checks for 2", async () => {
    let reply = "2";
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
        }),
      );
    });

    const provider: Provider = {
      id: "mock",
      name: "Mock",
      base_url: server.url,
      api_style: "openai",
      auth: { type: "bearer" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    };

    const state = createSetupState({
      config: createDefaultConfig(),
      providers: [provider],
    });
    stageProviderKey(state, "mock", "sk-staged-key");

    const passResults = await testSetupModels(["mock/chat:free", "other/missing:free"], state);
    expect(passResults[0]).toMatchObject({ model: "mock/chat:free", ok: true });
    expect(passResults[1]).toMatchObject({
      model: "other/missing:free",
      ok: false,
      message: "provider not found",
    });

    const sentBody = JSON.parse(server.requests[0]?.body ?? "{}") as {
      model: string;
      messages: Array<{ content: string }>;
    };
    expect(sentBody.model).toBe("chat:free");
    expect(sentBody.messages[0]?.content).toBe(MODEL_TEST_PROMPT);
    expect(server.requests[0]?.headers.authorization).toBe("Bearer sk-staged-key");

    reply = "12";
    const falsePositiveCheck = await testSetupModels(["mock/chat:free"], state);
    expect(falsePositiveCheck[0]?.ok).toBe(false);
    expect(falsePositiveCheck[0]?.message).toContain("expected 2");
  });

  it("tests providers that do not require an API key", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "2" } }] }));
    });
    const provider: Provider = {
      id: "public",
      name: "Public",
      base_url: server.url,
      api_style: "openai",
      auth: { type: "none" },
      models_endpoint: "/models",
      free_rule: { type: "suffix", value: ":free" },
    };
    const state = createSetupState({ config: createDefaultConfig(), providers: [provider] });

    await expect(testSetupModels(["public/chat:free"], state)).resolves.toMatchObject([
      { model: "public/chat:free", ok: true },
    ]);
  });
});
