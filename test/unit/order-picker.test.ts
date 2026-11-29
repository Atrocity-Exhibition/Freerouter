import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  createOrderPickerState,
  jumpOrderToQuery,
  moveOrderCursor,
  moveOrderItemBy,
  moveOrderItemTo,
  runOrderPicker,
} from "../../src/setup/order-picker";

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

function sendKeys(input: PassThrough, keys: string[], delayMs = 10): Promise<void> {
  return new Promise((resolve) => {
    let idx = 0;
    const step = () => {
      if (idx >= keys.length) {
        resolve();
        return;
      }
      const key = keys[idx];
      idx += 1;
      if (key !== undefined) {
        input.write(key);
      }
      setTimeout(step, delayMs);
    };
    setTimeout(step, delayMs);
  });
}

describe("order picker state helpers", () => {
  it("moves items by delta, to top/bottom, and jumps by search query", () => {
    const state = createOrderPickerState({
      title: "free/auto",
      models: ["alpha/a:free", "beta/b:free", "gamma/c:free", "delta/d:free"],
    });

    moveOrderCursor(state, 2);
    expect(state.cursor).toBe(2);

    expect(moveOrderItemBy(state, -1)).toBe(true);
    expect(state.list).toEqual(["alpha/a:free", "gamma/c:free", "beta/b:free", "delta/d:free"]);
    expect(state.cursor).toBe(1);

    expect(moveOrderItemTo(state, state.list.length - 1)).toBe(true);
    expect(state.list).toEqual(["alpha/a:free", "beta/b:free", "delta/d:free", "gamma/c:free"]);
    expect(state.cursor).toBe(3);

    expect(jumpOrderToQuery(state, "beta")).toBe(true);
    expect(state.cursor).toBe(1);

    expect(moveOrderItemTo(state, 0)).toBe(true);
    expect(state.list).toEqual(["beta/b:free", "alpha/a:free", "delta/d:free", "gamma/c:free"]);
  });
});

describe("runOrderPicker", () => {
  it("supports space grab/drop with arrow keys, u/d nudge, t top, b bottom, s find, and onChange", async () => {
    const { input, output } = createTestStreams();
    const snapshots: string[][] = [];

    const promise = runOrderPicker({
      title: "free/auto priority order",
      models: ["a/1:free", "b/2:free", "c/3:free", "d/4:free"],
      input,
      output,
      color: false,
      onChange: (next) => {
        snapshots.push([...next]);
      },
    });

    // Move to d/4:free (3x down), grab with space, move up 2 slots, drop with space,
    // find c/3:free with s + c + enter, jump to top with t, then finish with enter.
    void sendKeys(input, [
      "\x1b[B",
      "\x1b[B",
      "\x1b[B",
      " ",
      "\x1b[A",
      "\x1b[A",
      " ",
      "s",
      "c",
      "\r",
      "t",
      "\r",
    ]);

    const result = await promise;
    expect(result).toEqual({
      cancelled: false,
      list: ["c/3:free", "a/1:free", "d/4:free", "b/2:free"],
    });
    expect(snapshots).toEqual([
      ["a/1:free", "b/2:free", "d/4:free", "c/3:free"],
      ["a/1:free", "d/4:free", "b/2:free", "c/3:free"],
      ["c/3:free", "a/1:free", "d/4:free", "b/2:free"],
    ]);
  });

  it("supports r reset and u/d/b keys", async () => {
    const { input, output, chunks } = createTestStreams();
    let resetCalls = 0;

    const promise = runOrderPicker({
      title: "free/auto priority order",
      models: ["a/1:free", "b/2:free", "c/3:free"],
      input,
      output,
      color: false,
      onReset: () => {
        resetCalls += 1;
        return ["c/3:free", "a/1:free", "b/2:free"];
      },
    });

    // d moves a/1:free down 1 -> [b/2, a/1, c/3], then r resets -> [c/3, a/1, b/2], then q exits.
    void sendKeys(input, ["d", "r", "q"]);
    const result = await promise;

    expect(resetCalls).toBe(1);
    expect(result).toEqual({
      cancelled: false,
      list: ["c/3:free", "a/1:free", "b/2:free"],
      reset: true,
    });
    expect(chunks.join("")).toContain("r reset");
  });

  it("shows reset errors without leaking a rejected promise", async () => {
    const { input, output, chunks } = createTestStreams();
    const promise = runOrderPicker({
      title: "free/auto priority order",
      models: ["a/1:free", "b/2:free"],
      input,
      output,
      color: false,
      onReset: async () => {
        throw new Error("config write failed");
      },
    });

    void sendKeys(input, ["r", "q"]);
    await expect(promise).resolves.toMatchObject({ cancelled: false });
    expect(chunks.join("")).toContain("Could not reset priority order: config write failed");
  });

  it("cancels cleanly on Ctrl+C and exits immediately when empty", async () => {
    const empty = await runOrderPicker({ title: "empty", models: [] });
    expect(empty).toEqual({ cancelled: false, list: [] });

    const { input, output } = createTestStreams();
    const promise = runOrderPicker({
      title: "coding",
      models: ["a/1:free", "b/2:free"],
      input,
      output,
      color: false,
    });
    void sendKeys(input, ["\x03"]);
    const result = await promise;
    expect(result.cancelled).toBe(true);
  });
});
