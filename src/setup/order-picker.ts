import type { Key } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { ensureKeypressEvents } from "./model-picker";

export interface OrderPickerOptions {
  title: string;
  models: string[];
  staleModels?: Set<string>;
  onChange?: (list: string[]) => void | Promise<void>;
  onReset?: () => string[] | Promise<string[]>;
  input?: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
  output?: Writable & { isTTY?: boolean; columns?: number; rows?: number };
  color?: boolean;
}

export interface OrderPickerResult {
  cancelled: boolean;
  list: string[];
  reset?: boolean;
}

export type OrderPickerFn = (options: OrderPickerOptions) => Promise<OrderPickerResult>;

export interface OrderPickerState {
  title: string;
  list: string[];
  staleModels: Set<string>;
  cursor: number;
  offset: number;
  grabbed: boolean;
  searching: boolean;
  query: string;
  message?: string;
}

export function createOrderPickerState(options: OrderPickerOptions): OrderPickerState {
  return {
    title: options.title,
    list: [...options.models],
    staleModels: new Set(options.staleModels ?? []),
    cursor: 0,
    offset: 0,
    grabbed: false,
    searching: false,
    query: "",
  };
}

export function moveOrderCursor(state: OrderPickerState, delta: number): void {
  if (state.list.length === 0) {
    state.cursor = 0;
    return;
  }
  state.cursor = Math.max(0, Math.min(state.list.length - 1, state.cursor + delta));
}

export function moveOrderItemBy(state: OrderPickerState, delta: number): boolean {
  if (state.list.length < 2 || delta === 0) {
    return false;
  }
  const from = state.cursor;
  const to = Math.max(0, Math.min(state.list.length - 1, from + delta));
  if (from === to) {
    return false;
  }
  const [item] = state.list.splice(from, 1);
  if (item === undefined) {
    return false;
  }
  state.list.splice(to, 0, item);
  state.cursor = to;
  return true;
}

export function moveOrderItemTo(state: OrderPickerState, targetIndex: number): boolean {
  if (state.list.length < 2) {
    return false;
  }
  const from = state.cursor;
  const to = Math.max(0, Math.min(state.list.length - 1, targetIndex));
  if (from === to) {
    return false;
  }
  const [item] = state.list.splice(from, 1);
  if (item === undefined) {
    return false;
  }
  state.list.splice(to, 0, item);
  state.cursor = to;
  return true;
}

export function jumpOrderToQuery(state: OrderPickerState, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle || state.list.length === 0) {
    return false;
  }
  for (let offset = 0; offset < state.list.length; offset += 1) {
    const idx = (state.cursor + offset) % state.list.length;
    const candidate = state.list[idx];
    if (candidate?.toLowerCase().includes(needle)) {
      state.cursor = idx;
      return true;
    }
  }
  return false;
}

function paint(code: string, text: string, color: boolean): string {
  return color ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function render(
  state: OrderPickerState,
  output: Writable,
  color: boolean,
  viewport: number,
  canReset: boolean,
): void {
  const total = state.list.length;
  const modeLabel = state.grabbed ? paint("33", "  [GRABBED — ↑/↓ moves item]", color) : "";
  const title = `${state.title}  ${total} model(s)${modeLabel}`;
  const helpNav = "↑/↓ move  •  space grab/drop  •  u/d or [ / ] nudge  •  s find";
  const helpActions = `t/#1 top  •  b bottom${canReset ? "  •  r reset" : ""}  •  enter/q done`;
  const searchLine = state.searching
    ? `Find: ${state.query}█`
    : state.query
      ? `Find: ${state.query}  (s to search again)`
      : "Find: press s";

  if (state.cursor < state.offset) {
    state.offset = state.cursor;
  }
  if (state.cursor >= state.offset + viewport) {
    state.offset = state.cursor - viewport + 1;
  }
  state.offset = Math.max(0, Math.min(state.offset, Math.max(0, total - viewport)));

  const lines: string[] = [
    paint("1", title, color),
    paint("2", helpNav, color),
    paint("2", helpActions, color),
    searchLine,
    "",
  ];
  const listStart = lines.length;
  const end = Math.min(total, state.offset + viewport);
  for (let index = state.offset; index < end; index += 1) {
    const model = state.list[index];
    if (!model) continue;
    const active = index === state.cursor;
    const cursor = active ? (state.grabbed ? "↕" : ">") : " ";
    const stale = state.staleModels.has(model) ? paint("33", " (not in active cache)", color) : "";
    const tag = active && state.grabbed ? paint("33", " [moving]", color) : "";
    const line = `${cursor} ${index + 1}. ${model}${stale}${tag}`;
    lines.push(active ? paint(state.grabbed ? "33" : "36", line, color) : line);
  }
  if (state.offset > 0) {
    lines.splice(listStart, 0, paint("2", "  ↑ more", color));
  }
  if (end < total) {
    lines.push(paint("2", "  ↓ more", color));
  }
  lines.push("");
  if (state.message) {
    lines.push(state.message);
  } else {
    const current = state.list[state.cursor];
    lines.push(
      current
        ? state.grabbed
          ? `Moving #${state.cursor + 1}: ${current} (use ↑/↓, space to drop)`
          : `Selected #${state.cursor + 1}: ${current}`
        : "Empty route",
    );
  }

  output.write(`\x1b[2J\x1b[H${lines.join("\n")}\n`);
}

export async function runOrderPicker(options: OrderPickerOptions): Promise<OrderPickerResult> {
  const state = createOrderPickerState(options);
  if (state.list.length === 0) {
    return { cancelled: false, list: [] };
  }

  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const color = options.color ?? Boolean(output.isTTY && !process.env.NO_COLOR);
  const rows = output.rows ?? 24;
  const viewport = Math.max(5, Math.min(15, rows - 10));
  const canReset = Boolean(options.onReset);

  ensureKeypressEvents(input);
  input.setRawMode?.(true);
  input.resume();

  return new Promise<OrderPickerResult>((resolve, reject) => {
    let finished = false;
    let resetting = false;
    let resetApplied = false;
    let pendingSave: Promise<void> = Promise.resolve();
    let saveError: unknown;

    const notifyChange = () => {
      if (!options.onChange) return;
      const snapshot = [...state.list];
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
          list: [...state.list],
          ...(resetApplied ? { reset: true } : {}),
        });
      }, reject);
    };

    const applyMoveBy = (delta: number) => {
      const current = state.list[state.cursor];
      if (!moveOrderItemBy(state, delta)) {
        state.message =
          delta < 0 ? "Already at the top (#1)." : `Already at the bottom (#${state.list.length}).`;
        return;
      }
      resetApplied = false;
      state.message = `Moved ${current} to #${state.cursor + 1}.`;
      notifyChange();
    };

    const applyMoveTo = (index: number) => {
      const current = state.list[state.cursor];
      if (!moveOrderItemTo(state, index)) {
        state.message = index === 0 ? "Already at #1." : "Already at the bottom.";
        return;
      }
      resetApplied = false;
      state.message = `Moved ${current} to #${state.cursor + 1}.`;
      notifyChange();
    };

    const step = (delta: number, forceMove = false) => {
      if (state.grabbed || forceMove) {
        applyMoveBy(delta);
        return;
      }
      state.message = undefined;
      moveOrderCursor(state, delta);
    };

    const handleReset = async () => {
      if (!options.onReset || resetting) return;
      resetting = true;
      try {
        const nextList = await options.onReset();
        state.list = [...nextList];
        state.cursor = Math.min(state.cursor, Math.max(0, state.list.length - 1));
        state.grabbed = false;
        resetApplied = true;
        state.message = "Priority order reset to default.";
      } catch (error) {
        state.message = `Could not reset priority order: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        resetting = false;
      }
      render(state, output, color, viewport, canReset);
    };

    const onKey = (str: string | undefined, key: Key) => {
      if (finished) return;
      if (key.ctrl && key.name === "c") {
        finish(true);
        return;
      }
      if (resetting) return;

      if (state.searching) {
        switch (key.name) {
          case "escape":
            state.searching = false;
            state.query = "";
            state.message = undefined;
            render(state, output, color, viewport, canReset);
            return;
          case "return":
          case "enter":
            state.searching = false;
            render(state, output, color, viewport, canReset);
            return;
          case "backspace":
            state.query = state.query.slice(0, -1);
            if (state.query) {
              const found = jumpOrderToQuery(state, state.query);
              state.message = found ? undefined : `No match for "${state.query}".`;
            } else {
              state.message = undefined;
            }
            render(state, output, color, viewport, canReset);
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
              const found = jumpOrderToQuery(state, state.query);
              state.message = found ? undefined : `No match for "${state.query}".`;
              render(state, output, color, viewport, canReset);
            }
            return;
        }
      }

      if (str === "[") {
        applyMoveBy(-1);
        render(state, output, color, viewport, canReset);
        return;
      }
      if (str === "]") {
        applyMoveBy(1);
        render(state, output, color, viewport, canReset);
        return;
      }

      switch (key.name) {
        case "up":
        case "k":
          step(-1, Boolean(key.shift));
          break;
        case "down":
        case "j":
          step(1, Boolean(key.shift));
          break;
        case "pageup":
          step(-viewport);
          break;
        case "pagedown":
          step(viewport);
          break;
        case "home":
          if (state.grabbed) {
            applyMoveTo(0);
          } else {
            state.cursor = 0;
            state.message = undefined;
          }
          break;
        case "end":
          if (state.grabbed) {
            applyMoveTo(state.list.length - 1);
          } else {
            state.cursor = Math.max(0, state.list.length - 1);
            state.message = undefined;
          }
          break;
        case "space":
          state.grabbed = !state.grabbed;
          state.message = state.grabbed
            ? `Grabbed ${state.list[state.cursor]} — use ↑/↓ to move, space to drop.`
            : `Dropped ${state.list[state.cursor]} at #${state.cursor + 1}.`;
          break;
        case "u":
          applyMoveBy(-1);
          break;
        case "d":
          applyMoveBy(1);
          break;
        case "t":
        case "1":
          applyMoveTo(0);
          break;
        case "b":
          applyMoveTo(state.list.length - 1);
          break;
        case "s":
          state.searching = true;
          state.grabbed = false;
          state.query = "";
          state.message = undefined;
          break;
        case "r":
          if (options.onReset) {
            void handleReset();
            return;
          }
          break;
        case "return":
        case "enter":
        case "q":
        case "escape":
        case "left":
          finish(false);
          return;
      }

      render(state, output, color, viewport, canReset);
    };

    output.write("\x1b[?25l");
    render(state, output, color, viewport, canReset);
    input.on("keypress", onKey);
  });
}
