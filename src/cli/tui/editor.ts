import type { Usage } from "../../provider/types";
import { ansi, truncateEnd, workspaceRow } from "./theme";

export interface CursorPos {
  readonly row: number;
  readonly col: number;
}

const SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const MAX_MENU_ROWS = 5;
const PAD_X = 2;
const PAD = " ".repeat(PAD_X);
const PLACEHOLDER = "Ask anything, or type / for commands…";

export interface SlashCommand {
  readonly name: string;
  readonly argHint?: string;
  readonly description: string;
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: "help", description: "Show available commands and keyboard shortcuts" },
  { name: "clear", description: "Clear conversation history and start fresh" },
  { name: "model", argHint: "[name]", description: "Select or switch models" },
  { name: "effort", argHint: "[level]", description: "Set reasoning effort" },
  { name: "thinking", description: "Show or hide the model's reasoning" },
  { name: "usage", description: "Show cumulative token and prompt-cache stats" },
  { name: "context", description: "Show workspace path, git branch, and context file" },
  { name: "exit", description: "Quit Sift" },
];

export type KeyEvent =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "paste"; readonly text: string }
  | { readonly kind: "enter" }
  | { readonly kind: "tab" }
  | { readonly kind: "backspace" }
  | { readonly kind: "delete" }
  | { readonly kind: "left" }
  | { readonly kind: "right" }
  | { readonly kind: "up" }
  | { readonly kind: "down" }
  | { readonly kind: "home" }
  | { readonly kind: "end" }
  | { readonly kind: "escape" }
  | { readonly kind: "ctrl_c" }
  | { readonly kind: "ctrl_s" }
  | { readonly kind: "ctrl_d" }
  | { readonly kind: "ctrl_k" }
  | { readonly kind: "ctrl_l" }
  | { readonly kind: "ctrl_u" }
  | { readonly kind: "ctrl_w" };

export interface PasteState {
  inPaste: boolean;
  buffer: string;
}

export function createPasteState(): PasteState {
  return { inPaste: false, buffer: "" };
}

/** Parse a raw stdin UTF-8 chunk into structured KeyEvents, supporting bracketed paste. */
export function parseKeys(chunk: string, paste: PasteState): KeyEvent[] {
  const keys: KeyEvent[] = [];
  let i = 0;

  while (i < chunk.length) {
    if (paste.inPaste) {
      const end = chunk.indexOf(PASTE_END, i);
      if (end === -1) {
        paste.buffer += chunk.slice(i);
        break;
      }
      paste.buffer += chunk.slice(i, end);
      keys.push({ kind: "paste", text: paste.buffer });
      paste.buffer = "";
      paste.inPaste = false;
      i = end + PASTE_END.length;
      continue;
    }

    if (chunk.startsWith(PASTE_START, i)) {
      paste.inPaste = true;
      paste.buffer = "";
      i += PASTE_START.length;
      continue;
    }

    const ch = chunk[i] as string;
    const code = ch.charCodeAt(0);

    if (ch === "\x1b") {
      // Escape sequence or bare Escape key
      const next = chunk[i + 1];
      if (next === "[") {
        // CSI sequence: \x1b[ ... final byte (0x40..0x7E)
        let j = i + 2;
        while (j < chunk.length) {
          const c = chunk.charCodeAt(j);
          if (c >= 0x40 && c <= 0x7e) break;
          j++;
        }
        if (j < chunk.length) {
          const seq = chunk.slice(i + 2, j + 1);
          const mapped = mapCsi(seq);
          if (mapped) keys.push(mapped);
          i = j + 1;
          continue;
        }
      } else if (next === "O" && i + 2 < chunk.length) {
        const mapped = mapSs3(chunk[i + 2] as string);
        if (mapped) keys.push(mapped);
        i += 3;
        continue;
      }
      keys.push({ kind: "escape" });
      i++;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      keys.push({ kind: "enter" });
      if (ch === "\r" && chunk[i + 1] === "\n") i++;
      i++;
      continue;
    }
    if (ch === "\t") {
      keys.push({ kind: "tab" });
      i++;
      continue;
    }
    if (code === 0x7f || code === 0x08) {
      keys.push({ kind: "backspace" });
      i++;
      continue;
    }
    if (code === 0x01) {
      keys.push({ kind: "home" });
      i++;
      continue;
    }
    if (code === 0x13) {
      keys.push({ kind: "ctrl_s" });
      i++;
      continue;
    }
    if (code === 0x03) {
      keys.push({ kind: "ctrl_c" });
      i++;
      continue;
    }
    if (code === 0x04) {
      keys.push({ kind: "ctrl_d" });
      i++;
      continue;
    }
    if (code === 0x05) {
      keys.push({ kind: "end" });
      i++;
      continue;
    }
    if (code === 0x0b) {
      keys.push({ kind: "ctrl_k" });
      i++;
      continue;
    }
    if (code === 0x0c) {
      keys.push({ kind: "ctrl_l" });
      i++;
      continue;
    }
    if (code === 0x15) {
      keys.push({ kind: "ctrl_u" });
      i++;
      continue;
    }
    if (code === 0x17) {
      keys.push({ kind: "ctrl_w" });
      i++;
      continue;
    }
    if (code < 0x20) {
      // Ignore other control characters
      i++;
      continue;
    }

    // Gather contiguous printable UTF-8 text (preserving surrogate pairs & combining marks)
    let j = i + 1;
    while (j < chunk.length) {
      const c = chunk.charCodeAt(j);
      if (c < 0x20 || c === 0x7f) break;
      j++;
    }
    keys.push({ kind: "text", text: chunk.slice(i, j) });
    i = j;
  }

  return keys;
}

function mapCsi(seq: string): KeyEvent | undefined {
  switch (seq) {
    case "A":
      return { kind: "up" };
    case "B":
      return { kind: "down" };
    case "C":
      return { kind: "right" };
    case "D":
      return { kind: "left" };
    case "H":
    case "1~":
    case "7~":
      return { kind: "home" };
    case "F":
    case "4~":
    case "8~":
      return { kind: "end" };
    case "3~":
      return { kind: "delete" };
    default:
      return undefined;
  }
}

function mapSs3(code: string): KeyEvent | undefined {
  switch (code) {
    case "A":
      return { kind: "up" };
    case "B":
      return { kind: "down" };
    case "C":
      return { kind: "right" };
    case "D":
      return { kind: "left" };
    case "H":
      return { kind: "home" };
    case "F":
      return { kind: "end" };
    default:
      return undefined;
  }
}

export interface EditorState {
  readonly text: string;
  /** UTF-16 code unit offset, always aligned to a grapheme boundary. */
  readonly cursor: number;
  readonly history: readonly string[];
  readonly historyIndex: number;
  readonly historyDraft: string;
  readonly menuIndex: number;
  readonly menuDismissed: boolean;
  readonly pendingExit: boolean;
  readonly hint?: string;
}

export type EditorAction =
  | { readonly type: "none" }
  | { readonly type: "submit"; readonly text: string }
  | { readonly type: "redraw" }
  | { readonly type: "exit" };

export function createEditorState(): EditorState {
  return {
    text: "",
    cursor: 0,
    history: [],
    historyIndex: -1,
    historyDraft: "",
    menuIndex: 0,
    menuDismissed: false,
    pendingExit: false,
  };
}

/** Return matching slash commands when the popup menu should be shown. */
export function getSlashMatches(
  state: EditorState,
  commands: readonly SlashCommand[] = SLASH_COMMANDS,
): readonly SlashCommand[] {
  if (state.menuDismissed || !state.text.startsWith("/") || state.text.includes(" ")) {
    return [];
  }
  const query = state.text.slice(1).toLowerCase();
  if (query === "") return commands;
  const prefix = commands.filter((c) => c.name.startsWith(query));
  if (prefix.length > 0) return prefix;
  return commands.filter(
    (c) => c.name.includes(query) || c.description.toLowerCase().includes(query),
  );
}

export function reduceEditor(
  state: EditorState,
  key: KeyEvent,
  commands: readonly SlashCommand[] = SLASH_COMMANDS,
): { state: EditorState; action: EditorAction } {
  const menu = getSlashMatches(state, commands);
  const menuOpen = menu.length > 0;
  const resetExit: Partial<EditorState> =
    key.kind === "ctrl_c" ? {} : { pendingExit: false, hint: undefined };

  switch (key.kind) {
    case "ctrl_s":
      return { state, action: { type: "none" } };
    case "text":
    case "paste": {
      const inserted = key.kind === "paste" ? key.text.replace(/\r?\n|\r/g, " ") : key.text;
      if (inserted === "") return { state, action: { type: "none" } };
      const text = state.text.slice(0, state.cursor) + inserted + state.text.slice(state.cursor);
      const cursor = state.cursor + inserted.length;
      return {
        state: {
          ...state,
          ...resetExit,
          text,
          cursor,
          historyIndex: -1,
          menuIndex: 0,
          menuDismissed: false,
        },
        action: { type: "none" },
      };
    }

    case "backspace": {
      if (state.cursor === 0)
        return { state: { ...state, ...resetExit }, action: { type: "none" } };
      const prev = prevGraphemeIndex(state.text, state.cursor);
      const text = state.text.slice(0, prev) + state.text.slice(state.cursor);
      return {
        state: {
          ...state,
          ...resetExit,
          text,
          cursor: prev,
          historyIndex: -1,
          menuIndex: 0,
          menuDismissed: false,
        },
        action: { type: "none" },
      };
    }

    case "delete": {
      if (state.cursor >= state.text.length) {
        return { state: { ...state, ...resetExit }, action: { type: "none" } };
      }
      const next = nextGraphemeIndex(state.text, state.cursor);
      const text = state.text.slice(0, state.cursor) + state.text.slice(next);
      return {
        state: {
          ...state,
          ...resetExit,
          text,
          menuIndex: 0,
          menuDismissed: false,
        },
        action: { type: "none" },
      };
    }

    case "left":
      return {
        state: { ...state, ...resetExit, cursor: prevGraphemeIndex(state.text, state.cursor) },
        action: { type: "none" },
      };

    case "right":
      return {
        state: { ...state, ...resetExit, cursor: nextGraphemeIndex(state.text, state.cursor) },
        action: { type: "none" },
      };

    case "home":
      return { state: { ...state, ...resetExit, cursor: 0 }, action: { type: "none" } };

    case "end":
      return {
        state: { ...state, ...resetExit, cursor: state.text.length },
        action: { type: "none" },
      };

    case "ctrl_u": {
      const text = state.text.slice(state.cursor);
      return {
        state: { ...state, ...resetExit, text, cursor: 0, menuIndex: 0, menuDismissed: false },
        action: { type: "none" },
      };
    }

    case "ctrl_k": {
      const text = state.text.slice(0, state.cursor);
      return {
        state: { ...state, ...resetExit, text, menuIndex: 0, menuDismissed: false },
        action: { type: "none" },
      };
    }

    case "ctrl_w": {
      const prev = prevWordBoundary(state.text, state.cursor);
      const text = state.text.slice(0, prev) + state.text.slice(state.cursor);
      return {
        state: { ...state, ...resetExit, text, cursor: prev, menuIndex: 0, menuDismissed: false },
        action: { type: "none" },
      };
    }

    case "ctrl_l":
      return { state: { ...state, ...resetExit }, action: { type: "redraw" } };

    case "up": {
      if (menuOpen) {
        const idx = (state.menuIndex - 1 + menu.length) % menu.length;
        return { state: { ...state, ...resetExit, menuIndex: idx }, action: { type: "none" } };
      }
      if (state.history.length === 0) {
        return { state: { ...state, ...resetExit }, action: { type: "none" } };
      }
      const nextIdx =
        state.historyIndex === -1 ? state.history.length - 1 : Math.max(0, state.historyIndex - 1);
      const historyDraft = state.historyIndex === -1 ? state.text : state.historyDraft;
      const entry = state.history[nextIdx] ?? "";
      return {
        state: {
          ...state,
          ...resetExit,
          text: entry,
          cursor: entry.length,
          historyIndex: nextIdx,
          historyDraft,
          menuDismissed: true,
        },
        action: { type: "none" },
      };
    }

    case "down": {
      if (menuOpen) {
        const idx = (state.menuIndex + 1) % menu.length;
        return { state: { ...state, ...resetExit, menuIndex: idx }, action: { type: "none" } };
      }
      if (state.historyIndex === -1) {
        return { state: { ...state, ...resetExit }, action: { type: "none" } };
      }
      const nextIdx = state.historyIndex + 1;
      if (nextIdx >= state.history.length) {
        return {
          state: {
            ...state,
            ...resetExit,
            text: state.historyDraft,
            cursor: state.historyDraft.length,
            historyIndex: -1,
            menuDismissed: false,
          },
          action: { type: "none" },
        };
      }
      const entry = state.history[nextIdx] ?? "";
      return {
        state: {
          ...state,
          ...resetExit,
          text: entry,
          cursor: entry.length,
          historyIndex: nextIdx,
          menuDismissed: true,
        },
        action: { type: "none" },
      };
    }

    case "tab": {
      if (!menuOpen) return { state: { ...state, ...resetExit }, action: { type: "none" } };
      const chosen = menu[Math.min(state.menuIndex, menu.length - 1)];
      if (!chosen) return { state, action: { type: "none" } };
      const completed = chosen.argHint ? `/${chosen.name} ` : `/${chosen.name}`;
      return {
        state: {
          ...state,
          ...resetExit,
          text: completed,
          cursor: completed.length,
          menuIndex: 0,
          menuDismissed: !chosen.argHint,
        },
        action: { type: "none" },
      };
    }

    case "escape": {
      if (menuOpen) {
        return {
          state: { ...state, ...resetExit, menuDismissed: true },
          action: { type: "none" },
        };
      }
      if (state.text.length > 0) {
        return {
          state: { ...state, ...resetExit, text: "", cursor: 0, menuIndex: 0 },
          action: { type: "none" },
        };
      }
      return { state: { ...state, ...resetExit }, action: { type: "none" } };
    }

    case "ctrl_c": {
      if (state.text.length > 0) {
        return {
          state: {
            ...state,
            text: "",
            cursor: 0,
            historyIndex: -1,
            menuIndex: 0,
            menuDismissed: false,
            pendingExit: false,
            hint: "Input cleared · press Ctrl+C again to exit",
          },
          action: { type: "none" },
        };
      }
      if (state.pendingExit) {
        return { state, action: { type: "exit" } };
      }
      return {
        state: {
          ...state,
          pendingExit: true,
          hint: "Press Ctrl+C again (or Ctrl+D) to exit",
        },
        action: { type: "none" },
      };
    }

    case "ctrl_d": {
      if (state.text.length === 0) {
        return { state, action: { type: "exit" } };
      }
      return reduceEditor(state, { kind: "delete" }, commands);
    }

    case "enter": {
      let submitted = state.text.trim();
      if (menuOpen) {
        const chosen = menu[Math.min(state.menuIndex, menu.length - 1)];
        if (chosen) {
          submitted = `/${chosen.name}`;
        }
      }
      if (submitted === "") {
        return { state: { ...state, ...resetExit }, action: { type: "none" } };
      }
      const history =
        state.history.at(-1) === submitted
          ? state.history
          : [...state.history.slice(-99), submitted];
      return {
        state: {
          ...state,
          ...resetExit,
          text: "",
          cursor: 0,
          history,
          historyIndex: -1,
          historyDraft: "",
          menuIndex: 0,
          menuDismissed: false,
        },
        action: { type: "submit", text: submitted },
      };
    }
  }
}

export interface FooterMeta {
  readonly workspaceLabel: string;
  readonly workspaceAbs: string;
  readonly branch?: string;
  readonly model: string;
  readonly showThinking: boolean;
  readonly usage: Usage;
  readonly hint?: string;
}

export function renderPromptArea(
  state: EditorState,
  meta: FooterMeta,
  cols: number,
  commands: readonly SlashCommand[] = SLASH_COMMANDS,
): { lines: string[]; cursor: CursorPos } {
  const inner = Math.max(16, cols - PAD_X * 2);
  const divider = `${PAD}${ansi.accent("─".repeat(inner))}`;
  const promptPrefix = `${ansi.accentBold("❯")} `;
  const prefixWidth = 2;
  const avail = Math.max(8, inner - prefixWidth - 1);

  const { visibleText, cursorCol } = sliceVisibleInput(state.text, state.cursor, avail);
  const inputLine =
    state.text === ""
      ? `${PAD}${promptPrefix}${ansi.muted(`\x1b[7m${PLACEHOLDER[0]}\x1b[27m${truncateEnd(PLACEHOLDER.slice(1), inner - prefixWidth - 1)}`)}`
      : `${PAD}${promptPrefix}${renderInputWithCursor(visibleText, cursorCol)}`;

  const lines: string[] = [divider, inputLine, divider];

  const menu = getSlashMatches(state, commands);
  if (menu.length > 0) {
    const selected = Math.min(state.menuIndex, menu.length - 1);
    const windowStart = computeWindowStart(selected, menu.length, MAX_MENU_ROWS);
    const windowEnd = Math.min(menu.length, windowStart + MAX_MENU_ROWS);
    const nameWidth = Math.max(10, ...menu.map((c) => c.name.length + 1));

    for (let i = windowStart; i < windowEnd; i++) {
      const cmd = menu[i] as SlashCommand;
      const isSelected = i === selected;
      const pointer = isSelected ? ansi.accentBold("→ ") : "  ";
      const nameCol = `/${cmd.name}`.padEnd(nameWidth + 2, " ");
      const desc = cmd.argHint ? `${cmd.argHint} — ${cmd.description}` : cmd.description;
      const descAvail = Math.max(8, inner - 2 - (nameWidth + 2));
      const clippedDesc =
        Bun.stringWidth(desc) > descAvail ? `${Bun.sliceAnsi(desc, 0, descAvail - 1)}…` : desc;

      if (isSelected) {
        lines.push(`${PAD}${pointer}${ansi.menuSelected(nameCol)}${ansi.accent(clippedDesc)}`);
      } else {
        lines.push(`${PAD}${pointer}${ansi.bright(nameCol)}${ansi.muted(clippedDesc)}`);
      }
    }
    if (menu.length > MAX_MENU_ROWS) {
      lines.push(`${PAD}  ${ansi.muted(`(${selected + 1}/${menu.length})`)}`);
    }
  } else if (state.hint) {
    lines.push(`${PAD}  ${ansi.yellow(state.hint)}`);
  }

  lines.push(...renderFooter(meta, cols));

  return {
    lines,
    cursor: { row: 1, col: PAD_X + prefixWidth + cursorCol },
  };
}

export function renderFooter(meta: FooterMeta, cols: number): string[] {
  const inner = Math.max(16, cols - PAD_X * 2);
  const line1 = `${PAD}${workspaceRow(meta.workspaceAbs, meta.workspaceLabel, meta.branch, inner)}`;

  const leftText = meta.hint ? meta.hint : formatUsageSummary(meta.usage);
  const rightText = `${meta.model}${meta.showThinking ? " · thinking" : ""}`;

  const leftStyled = meta.hint ? ansi.yellow(leftText) : ansi.muted(leftText);
  const rightStyled = ansi.muted(rightText);
  const gap = inner - Bun.stringWidth(leftText) - Bun.stringWidth(rightText);

  const line2 =
    gap >= 2
      ? `${PAD}${leftStyled}${" ".repeat(gap)}${rightStyled}`
      : Bun.stringWidth(rightText) < inner
        ? `${PAD}${rightStyled}`
        : `${PAD}${ansi.muted(Bun.sliceAnsi(rightText, 0, inner))}`;

  return [line1, line2];
}

function renderInputWithCursor(text: string, cursorCol: number): string {
  let col = 0;
  for (const g of graphemes(text)) {
    const w = Bun.stringWidth(g.segment);
    if (col >= cursorCol) {
      const before = text.slice(0, g.index);
      const after = text.slice(g.index + g.segment.length);
      return `${before}\x1b[7m${g.segment}\x1b[27m${after}`;
    }
    col += w;
  }
  return `${text}\x1b[7m \x1b[27m`;
}

export function formatUsageSummary(usage: Usage): string {
  if (!usage.calls) return "ready · /help";
  if (!usage.reported.inputTokens && !usage.reported.outputTokens) return "usage unknown";
  const count = (key: "inputTokens" | "outputTokens") =>
    usage.reported[key] ? formatTokens(usage[key]) : "?";
  const parts = [`↑${count("inputTokens")}`, `↓${count("outputTokens")}`];
  const pct = cacheHitRate(usage);
  if (usage.reported.inputTokens === "partial" || usage.reported.outputTokens === "partial") {
    parts.push("· partial");
  } else if (pct !== undefined && usage.cacheReadTokens > 0) {
    parts.push(`· ${pct}% cached`);
  }
  return parts.join(" ");
}

export function cacheHitRate(usage: Usage): number | undefined {
  if (
    usage.reported.inputTokens !== true ||
    usage.reported.cacheReadTokens !== true ||
    !usage.inputTokens
  )
    return;
  return Math.min(100, Math.round((usage.cacheReadTokens / usage.inputTokens) * 100));
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function computeWindowStart(selected: number, total: number, maxRows: number): number {
  if (total <= maxRows) return 0;
  const half = Math.floor(maxRows / 2);
  return Math.max(0, Math.min(total - maxRows, selected - half));
}

function sliceVisibleInput(
  text: string,
  cursor: number,
  availCols: number,
): { visibleText: string; cursorCol: number } {
  const beforeCursor = text.slice(0, cursor);
  const beforeWidth = Bun.stringWidth(beforeCursor);
  const fullWidth = Bun.stringWidth(text);
  if (fullWidth < availCols) {
    return { visibleText: text, cursorCol: beforeWidth };
  }

  // Keep cursor inside the visible window with a small margin
  const scrollStart = Math.max(0, beforeWidth - (availCols - 2));
  const visibleText = Bun.sliceAnsi(text, scrollStart, scrollStart + availCols);
  const cursorCol = Math.min(availCols - 1, beforeWidth - scrollStart);
  return { visibleText, cursorCol };
}

function graphemes(text: string): Array<{ segment: string; index: number }> {
  return [...SEGMENTER.segment(text)];
}

function prevGraphemeIndex(text: string, cursor: number): number {
  let prev = 0;
  for (const g of graphemes(text)) {
    if (g.index >= cursor) break;
    prev = g.index;
  }
  return prev;
}

function nextGraphemeIndex(text: string, cursor: number): number {
  for (const g of graphemes(text)) {
    if (g.index > cursor) return g.index;
  }
  return text.length;
}

function prevWordBoundary(text: string, cursor: number): number {
  let i = cursor;
  while (i > 0 && /\s/.test(text[i - 1] ?? "")) i--;
  while (i > 0 && !/\s/.test(text[i - 1] ?? "")) i--;
  return i;
}
