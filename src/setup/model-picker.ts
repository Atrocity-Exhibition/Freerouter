import { emitKeypressEvents, type Key } from "node:readline";
import type { Readable, Writable } from "node:stream";

export interface ModelPickerTestResult {
  model: string;
  ok: boolean;
  message: string;
  latencyMs?: number;
}

export interface ModelPickerOptions {
  models: string[];
  disabled: string[];
  primaryModel?: string;
  onTest: (models: string[]) => Promise<ModelPickerTestResult[]>;
  onChange?: (snapshot: { disabled: string[]; primaryModel?: string }) => void | Promise<void>;
  input?: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
  output?: Writable & { isTTY?: boolean; columns?: number; rows?: number };
  color?: boolean;
}

export interface ModelPickerResult {
  cancelled: boolean;
  disabled: string[];
  primaryModel?: string;
}

export type ModelPickerFn = (options: ModelPickerOptions) => Promise<ModelPickerResult>;

interface PickerState {
  models: string[];
  filtered: string[];
  cursor: number;
  offset: number;
  query: string;
  searching: boolean;
  selected: Set<string>;
  disabled: Set<string>;
  primaryModel?: string;
  results: Map<string, ModelPickerTestResult>;
  testing: boolean;
  message?: string;
}

const KEYPRESS_STREAMS = new WeakSet<object>();

export function ensureKeypressEvents(input: Readable): void {
  if (KEYPRESS_STREAMS.has(input)) {
    return;
  }
  emitKeypressEvents(input);
  KEYPRESS_STREAMS.add(input);
}

export function createPickerState(options: ModelPickerOptions): PickerState {
  return {
    models: [...options.models],
    filtered: [...options.models],
    cursor: 0,
    offset: 0,
    query: "",
    searching: false,
    selected: new Set(),
    disabled: new Set(options.disabled),
    primaryModel: options.primaryModel,
    results: new Map(),
    testing: false,
  };
}

function currentModel(state: PickerState): string | undefined {
  return state.filtered[state.cursor];
}

export function targetModels(state: PickerState): string[] {
  if (state.selected.size > 0) {
    return state.models.filter((model) => state.selected.has(model));
  }
  const current = currentModel(state);
  return current ? [current] : [];
}

export function refilter(state: PickerState): void {
  const previous = currentModel(state);
  const query = state.query.trim().toLowerCase();
  state.filtered = query
    ? state.models.filter((model) => model.toLowerCase().includes(query))
    : [...state.models];
  const previousIndex = previous ? state.filtered.indexOf(previous) : -1;
  state.cursor = Math.max(previousIndex, 0);
}

export function moveCursor(state: PickerState, delta: number): void {
  if (state.filtered.length === 0) {
    state.cursor = 0;
    return;
  }
  state.cursor = Math.max(0, Math.min(state.filtered.length - 1, state.cursor + delta));
}

function paint(code: string, text: string, color: boolean): string {
  return color ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function render(state: PickerState, output: Writable, color: boolean, viewport: number): void {
  const total = state.models.length;
  const shown = state.filtered.length;
  const selectedCount = state.selected.size;
  const title = `FreeRouter models  ${shown}/${total} shown${selectedCount > 0 ? `  ${selectedCount} selected` : ""}`;
  const helpNav = "↑/↓ move  •  space select  •  s search";
  const helpActions = "d primary  •  x disable  •  t test  •  enter/q back";
  const searchLine = state.searching
    ? `Search: ${state.query}█`
    : state.query
      ? `Search: ${state.query}  (s to edit, esc clears)`
      : "Search: press s";

  if (state.cursor < state.offset) {
    state.offset = state.cursor;
  }
  if (state.cursor >= state.offset + viewport) {
    state.offset = state.cursor - viewport + 1;
  }
  state.offset = Math.max(0, Math.min(state.offset, Math.max(0, shown - viewport)));

  const lines: string[] = [
    paint("1", title, color),
    paint("2", helpNav, color),
    paint("2", helpActions, color),
    searchLine,
    "",
  ];
  const listStart = lines.length;
  const end = Math.min(shown, state.offset + viewport);
  for (let index = state.offset; index < end; index += 1) {
    const model = state.filtered[index];
    if (!model) continue;
    const cursor = index === state.cursor ? ">" : " ";
    const selected = state.selected.has(model) ? "[x]" : "[ ]";
    const tags: string[] = [];
    if (state.primaryModel === model) {
      tags.push(paint("32", "[primary]", color));
    }
    if (state.disabled.has(model)) {
      tags.push(paint("33", "[disabled]", color));
    }
    const result = state.results.get(model);
    if (result) {
      tags.push(result.ok ? paint("32", "[ok]", color) : paint("31", "[fail]", color));
    }
    const suffix = tags.length > 0 ? `  ${tags.join(" ")}` : "";
    const line = `${cursor} ${selected} ${model}${suffix}`;
    lines.push(index === state.cursor ? paint("36", line, color) : line);
  }
  if (shown === 0) {
    lines.push(`  (no models match "${state.query}")`);
  }
  if (state.offset > 0) {
    lines.splice(listStart, 0, paint("2", "  ↑ more", color));
  }
  if (end < shown) {
    lines.push(paint("2", "  ↓ more", color));
  }
  lines.push("");
  if (state.testing) {
    lines.push(paint("33", "Testing models...", color));
  } else if (state.message) {
    lines.push(state.message);
  } else {
    const current = currentModel(state);
    const result = current ? state.results.get(current) : undefined;
    lines.push(
      current
        ? `Current: ${current}${state.primaryModel === current ? " (primary)" : ""}${result ? ` — ${result.message}` : ""}`
        : "No model selected",
    );
  }

  output.write(`\x1b[2J\x1b[H${lines.join("\n")}\n`);
}

function summarizeResults(results: ModelPickerTestResult[]): string {
  if (results.length === 1 && results[0]) {
    const single = results[0];
    return `${single.model}: ${single.message}`;
  }
  const passed = results.filter((result) => result.ok).length;
  return `Tested ${results.length} model(s): ${passed} passed, ${results.length - passed} failed.`;
}

export async function runModelPicker(options: ModelPickerOptions): Promise<ModelPickerResult> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const color = options.color ?? Boolean(output.isTTY && !process.env.NO_COLOR);
  const rows = output.rows ?? 24;
  const viewport = Math.max(5, Math.min(15, rows - 10));
  const state = createPickerState(options);

  ensureKeypressEvents(input);
  input.setRawMode?.(true);
  input.resume();

  return new Promise<ModelPickerResult>((resolve, reject) => {
    let finished = false;
    let pendingSave: Promise<void> = Promise.resolve();
    let saveError: unknown;

    const notifyChange = () => {
      if (!options.onChange) return;
      const snapshot = {
        disabled: [...state.disabled].sort(),
        primaryModel: state.primaryModel,
      };
      pendingSave = pendingSave
        .then(
          () => Promise.resolve(options.onChange?.(snapshot)),
          () => Promise.resolve(options.onChange?.(snapshot)),
        )
        .then(
          () => {},
          (error: unknown) => {
            saveError ??= error;
          },
        );
    };

    const finish = (cancelled: boolean) => {
      if (finished) return;
      finished = true;
      input.removeListener("keypress", onKey);
      input.setRawMode?.(false);
      input.pause();
      output.write("\x1b[?25h\n");
      void pendingSave.then(() => {
        if (saveError !== undefined) {
          reject(saveError);
          return;
        }
        resolve({
          cancelled,
          disabled: [...state.disabled].sort(),
          primaryModel: state.primaryModel,
        });
      }, reject);
    };

    const toggleDisabled = () => {
      const targets = targetModels(state);
      if (targets.length === 0) {
        state.message = "No model selected.";
        return;
      }
      const allDisabled = targets.every((model) => state.disabled.has(model));
      for (const model of targets) {
        if (allDisabled) {
          state.disabled.delete(model);
        } else {
          state.disabled.add(model);
        }
      }
      state.message = `${allDisabled ? "Enabled" : "Disabled"} ${targets.length} model(s).`;
      if (state.primaryModel && state.disabled.has(state.primaryModel)) {
        state.primaryModel = undefined;
        state.message += " Primary model cleared because it was disabled.";
      }
      notifyChange();
    };

    const setDefault = () => {
      const model = currentModel(state);
      if (!model) {
        state.message = "No model selected.";
        return;
      }
      if (state.disabled.has(model)) {
        state.message = `Cannot set ${model} as primary while it is disabled. Press x to enable it first.`;
        return;
      }
      state.primaryModel = model;
      state.message = `Primary model: ${model}`;
      notifyChange();
    };

    const toggleSelection = () => {
      const model = currentModel(state);
      if (!model) return;
      if (state.selected.has(model)) {
        state.selected.delete(model);
      } else {
        state.selected.add(model);
      }
      state.message = `${state.selected.size} model(s) selected.`;
    };

    const runTests = async () => {
      const targets = targetModels(state);
      if (targets.length === 0) {
        state.message = "No model selected.";
        render(state, output, color, viewport);
        return;
      }
      state.testing = true;
      state.message = `Testing ${targets.length} model(s)...`;
      render(state, output, color, viewport);
      try {
        const results = await options.onTest(targets);
        for (const result of results) {
          state.results.set(result.model, result);
        }
        state.message = summarizeResults(results);
      } catch (error) {
        state.message = `Test failed: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        state.testing = false;
        render(state, output, color, viewport);
      }
    };

    const onKey = (str: string | undefined, key: Key) => {
      if (finished) return;
      if (key.ctrl && key.name === "c") {
        finish(true);
        return;
      }
      if (state.testing) {
        return;
      }

      if (state.searching) {
        switch (key.name) {
          case "escape":
            state.searching = false;
            state.query = "";
            refilter(state);
            render(state, output, color, viewport);
            return;
          case "return":
          case "enter":
            state.searching = false;
            render(state, output, color, viewport);
            return;
          case "backspace":
            state.query = state.query.slice(0, -1);
            refilter(state);
            render(state, output, color, viewport);
            return;
          case "up":
            moveCursor(state, -1);
            render(state, output, color, viewport);
            return;
          case "down":
            moveCursor(state, 1);
            render(state, output, color, viewport);
            return;
          case "pageup":
            moveCursor(state, -viewport);
            render(state, output, color, viewport);
            return;
          case "pagedown":
            moveCursor(state, viewport);
            render(state, output, color, viewport);
            return;
          case "home":
            state.cursor = 0;
            render(state, output, color, viewport);
            return;
          case "end":
            state.cursor = Math.max(0, state.filtered.length - 1);
            render(state, output, color, viewport);
            return;
          default:
            if (
              !key.ctrl &&
              !key.meta &&
              typeof str === "string" &&
              str.length === 1 &&
              str >= " "
            ) {
              state.query += str;
              refilter(state);
              render(state, output, color, viewport);
            }
            return;
        }
      }

      switch (key.name) {
        case "up":
        case "k":
          moveCursor(state, -1);
          break;
        case "down":
        case "j":
          moveCursor(state, 1);
          break;
        case "pageup":
          moveCursor(state, -viewport);
          break;
        case "pagedown":
          moveCursor(state, viewport);
          break;
        case "home":
          state.cursor = 0;
          break;
        case "end":
          state.cursor = Math.max(0, state.filtered.length - 1);
          break;
        case "space":
          toggleSelection();
          break;
        case "x":
          toggleDisabled();
          break;
        case "d":
          setDefault();
          break;
        case "t":
          void runTests();
          return;
        case "s":
          state.searching = true;
          state.message = undefined;
          break;
        case "return":
        case "enter":
        case "q":
        case "escape":
          finish(false);
          return;
        default:
          return;
      }
      render(state, output, color, viewport);
    };

    input.on("keypress", onKey);
    render(state, output, color, viewport);
  });
}
