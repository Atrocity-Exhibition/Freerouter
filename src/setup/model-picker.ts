import { emitKeypressEvents, type Key } from "node:readline";
import type { Readable, Writable } from "node:stream";

export interface ModelPickerTestResult {
  model: string;
  ok: boolean;
  skipped?: boolean;
  message: string;
  latencyMs?: number;
}

export interface ModelPickerTestHooks {
  onProgress?: (completed: number, total: number, latest: ModelPickerTestResult) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ModelPickerOptions {
  models: string[];
  disabled: string[];
  tightQuotaProviders?: Set<string>;
  onTest: (models: string[], hooks?: ModelPickerTestHooks) => Promise<ModelPickerTestResult[]>;
  onChange?: (snapshot: { disabled: string[] }) => void | Promise<void>;
  input?: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
  output?: Writable & { isTTY?: boolean; columns?: number; rows?: number };
  color?: boolean;
}

export interface ModelPickerResult {
  cancelled: boolean;
  disabled: string[];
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
  results: Map<string, ModelPickerTestResult>;
  testing: boolean;
  testingAll: boolean;
  testingScopeLabel?: string;
  testingProgress?: { completed: number; total: number; latest?: ModelPickerTestResult };
  confirmDisableFailed: string[] | null;
  confirmIncludeTightQuota: { targets: string[]; tightProviders: string[] } | null;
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
    results: new Map(),
    testing: false,
    testingAll: false,
    confirmDisableFailed: null,
    confirmIncludeTightQuota: null,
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
  const helpActions =
    "x disable  •  t test  •  u test all  •  f disable failed  •  enter/esc/q back";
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
    if (state.disabled.has(model)) {
      tags.push(paint("33", "[disabled]", color));
    }
    const result = state.results.get(model);
    if (result) {
      tags.push(
        result.skipped
          ? paint("33", "[skip]", color)
          : result.ok
            ? paint("32", "[ok]", color)
            : paint("31", "[fail]", color),
      );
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
    const progress = state.testingProgress;
    if (state.testingAll) {
      const counts = progress ? ` (${progress.completed}/${progress.total})` : "";
      const latest = progress?.latest
        ? ` — ${progress.latest.model}: ${
            progress.latest.skipped ? "skip" : progress.latest.ok ? "ok" : "fail"
          }`
        : "";
      lines.push(
        paint(
          "33",
          `Testing ${state.testingScopeLabel ?? "all"} ${progress?.total ?? state.models.length} model(s) (this may take a while)...${counts}${latest}`,
          color,
        ),
      );
    } else {
      const counts =
        progress && progress.total > 1 ? ` (${progress.completed}/${progress.total})` : "";
      lines.push(paint("33", `Testing models...${counts}`, color));
    }
  } else if (state.confirmIncludeTightQuota !== null) {
    lines.push(
      paint(
        "33",
        state.message ??
          `Include tight daily-quota provider(s) (${state.confirmIncludeTightQuota.tightProviders.join(", ")})? (y/n)`,
        color,
      ),
    );
  } else if (state.confirmDisableFailed !== null) {
    lines.push(
      paint(
        "33",
        state.message ?? `Disable ${state.confirmDisableFailed.length} failed model(s)? (y/n)`,
        color,
      ),
    );
  } else if (state.message) {
    lines.push(state.message);
  } else {
    const current = currentModel(state);
    const result = current ? state.results.get(current) : undefined;
    lines.push(
      current ? `Current: ${current}${result ? ` — ${result.message}` : ""}` : "No model selected",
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
  const skipped = results.filter((result) => result.skipped).length;
  const failed = results.length - passed - skipped;
  if (skipped > 0) {
    return `Tested ${results.length} model(s): ${passed} passed, ${failed} failed, ${skipped} skipped.`;
  }
  return `Tested ${results.length} model(s): ${passed} passed, ${failed} failed.`;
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
    let activeTestController: AbortController | undefined;

    const notifyChange = () => {
      if (!options.onChange) return;
      const snapshot = {
        disabled: [...state.disabled].sort(),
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
      activeTestController?.abort();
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
      notifyChange();
    };

    const failedEnabledModels = (results?: ModelPickerTestResult[]): string[] => {
      if (results) {
        return results
          .filter((result) => !result.ok && !result.skipped && !state.disabled.has(result.model))
          .map((result) => result.model);
      }
      return [...state.results.values()]
        .filter((result) => !result.ok && !result.skipped && !state.disabled.has(result.model))
        .map((result) => result.model);
    };

    const disableFailedModels = (targets: string[]) => {
      let count = 0;
      for (const model of targets) {
        if (!state.disabled.has(model)) {
          state.disabled.add(model);
          count += 1;
        }
      }
      if (count > 0) {
        state.message = `Disabled ${count} failed model(s).`;
        notifyChange();
      } else {
        state.message = "No failed models to disable.";
      }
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

    const runTests = async (targets: string[], all: boolean, scopeLabel = "all") => {
      if (targets.length === 0) {
        state.message = "No model selected.";
        render(state, output, color, viewport);
        return;
      }
      const controller = new AbortController();
      activeTestController = controller;
      state.testing = true;
      state.testingAll = all;
      state.testingScopeLabel = scopeLabel;
      state.testingProgress = { completed: 0, total: targets.length };
      state.confirmDisableFailed = null;
      state.confirmIncludeTightQuota = null;
      state.message = all
        ? `Testing ${scopeLabel} ${targets.length} model(s) (this may take a while)...`
        : `Testing ${targets.length} model(s)...`;
      render(state, output, color, viewport);
      try {
        const results = await options.onTest(targets, {
          signal: controller.signal,
          onProgress: (completed, total, latest) => {
            if (finished || controller.signal.aborted) return;
            state.results.set(latest.model, latest);
            state.testingProgress = { completed, total, latest };
            render(state, output, color, viewport);
          },
        });
        if (finished || controller.signal.aborted) {
          return;
        }
        for (const result of results) {
          state.results.set(result.model, result);
        }
        const summary = summarizeResults(results);
        const newlyFailed = failedEnabledModels(results);
        if (all) {
          if (newlyFailed.length > 0) {
            state.confirmDisableFailed = newlyFailed;
            state.message = `${summary} Disable ${newlyFailed.length} failed model(s)? (y/n)`;
          } else if (results.some((result) => !result.ok && !result.skipped)) {
            state.message = `${summary} (failed models already disabled)`;
          } else if (results.some((result) => result.skipped)) {
            state.message = summary;
          } else {
            state.message = `Tested ${scopeLabel} ${results.length} model(s): all passed.`;
          }
        } else if (newlyFailed.length > 0) {
          state.message = `${summary} Press f to disable ${newlyFailed.length} failed model(s).`;
        } else {
          state.message = summary;
        }
      } catch (error) {
        if (!finished && !controller.signal.aborted) {
          state.message = `Test failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      } finally {
        if (activeTestController === controller) {
          activeTestController = undefined;
        }
        state.testing = false;
        state.testingAll = false;
        state.testingScopeLabel = undefined;
        state.testingProgress = undefined;
        if (!finished) {
          render(state, output, color, viewport);
        }
      }
    };

    const onKey = (str: string | undefined, key: Key) => {
      if (finished) return;
      if (key.ctrl && key.name === "c") {
        finish(true);
        return;
      }
      if (state.testing) {
        if (key.name === "escape" || key.name === "q") {
          finish(false);
        }
        return;
      }

      if (state.confirmIncludeTightQuota !== null) {
        const lower = str?.toLowerCase();
        const pending = state.confirmIncludeTightQuota;
        if (lower === "y" || key.name === "y") {
          state.confirmIncludeTightQuota = null;
          void runTests(pending.targets, true, state.testingScopeLabel ?? "all");
          return;
        }
        if (lower === "n" || key.name === "n") {
          state.confirmIncludeTightQuota = null;
          const tightSet = new Set(pending.tightProviders);
          const remaining = pending.targets.filter((model) => {
            const slash = model.indexOf("/");
            const providerId = slash > 0 ? model.slice(0, slash) : model;
            return !tightSet.has(providerId);
          });
          if (remaining.length === 0) {
            state.message = "Skipped tight daily-quota provider(s); no other models to test.";
            render(state, output, color, viewport);
            return;
          }
          void runTests(remaining, true, state.testingScopeLabel ?? "all");
          return;
        }
        if (key.name === "escape" || key.name === "q") {
          state.confirmIncludeTightQuota = null;
          state.message = "Cancelled model test.";
          render(state, output, color, viewport);
          return;
        }
        return;
      }

      if (state.confirmDisableFailed !== null) {
        const lower = str?.toLowerCase();
        if (lower === "y" || key.name === "y") {
          const targets = state.confirmDisableFailed;
          state.confirmDisableFailed = null;
          disableFailedModels(targets);
          render(state, output, color, viewport);
          return;
        }
        if (
          lower === "n" ||
          key.name === "n" ||
          key.name === "escape" ||
          key.name === "return" ||
          key.name === "enter" ||
          key.name === "q"
        ) {
          state.confirmDisableFailed = null;
          state.message = "Kept failed model(s) enabled. Press f to disable failed models anytime.";
          render(state, output, color, viewport);
          return;
        }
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
        case "t":
          void runTests(targetModels(state), false);
          return;
        case "u": {
          const isFiltered =
            state.query.trim().length > 0 && state.filtered.length < state.models.length;
          const targets = isFiltered ? [...state.filtered] : [...state.models];
          const scopeLabel = isFiltered ? "shown" : "all";
          const tightSet = options.tightQuotaProviders;
          if (tightSet && tightSet.size > 0) {
            const tightProviders: string[] = [];
            const seenTight = new Set<string>();
            for (const model of targets) {
              const slash = model.indexOf("/");
              const providerId = slash > 0 ? model.slice(0, slash) : model;
              if (tightSet.has(providerId) && !seenTight.has(providerId)) {
                seenTight.add(providerId);
                tightProviders.push(providerId);
              }
            }
            if (tightProviders.length > 0) {
              state.testingScopeLabel = scopeLabel;
              state.confirmIncludeTightQuota = { targets, tightProviders };
              state.message = `Include tight daily-quota provider(s) (${tightProviders.join(", ")})? (y/n)`;
              render(state, output, color, viewport);
              return;
            }
          }
          void runTests(targets, true, scopeLabel);
          return;
        }
        case "f": {
          const targets = failedEnabledModels();
          if (targets.length === 0) {
            state.message = "No failed models to disable.";
          } else {
            disableFailedModels(targets);
          }
          break;
        }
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
