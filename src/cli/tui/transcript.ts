import path from "node:path";
import type { FileChange } from "../../tools/registry";
import type { ContextFile } from "../context";
import { renderMarkdown } from "./markdown";
import {
  ansi,
  closeRowStyles,
  fileLink,
  formatFileChange,
  truncateEnd,
  workspaceRow,
} from "./theme";

const PAD = "  ";
const MAX_REASONING_LINES = 10;
const MAX_CACHED_WIDTHS = 4;
const BANNER_INDENT = 10;
const FILE_TOOLS = new Set(["read_file", "edit_file", "write_file"]);

export type Tone = "ok" | "warn" | "error" | "info";

export type TranscriptItem =
  | {
      readonly kind: "banner";
      readonly model: string;
      readonly workspaceLabel: string;
      readonly workspaceAbs: string;
      readonly branch?: string;
      readonly contextFile?: ContextFile;
    }
  | { readonly kind: "warning"; readonly text: string }
  | { readonly kind: "user"; readonly text: string }
  | { readonly kind: "reasoning"; readonly text: string }
  | {
      readonly kind: "tool";
      readonly name: string;
      readonly arg?: string;
      readonly durationMs: number;
      readonly error?: string;
    }
  | { readonly kind: "change"; readonly change: FileChange }
  | { readonly kind: "reply"; readonly markdown: string }
  | { readonly kind: "notice"; readonly tone: Tone; readonly text: string }
  | { readonly kind: "block"; readonly lines: readonly string[] };

/** Every conversation item, kept so the whole transcript can be laid out again at any width. */
export class Transcript {
  private items: TranscriptItem[] = [];
  private readonly cache = new WeakMap<TranscriptItem, Map<number, readonly string[]>>();
  private flat: { cols: number; lines: string[]; starts: number[] } | undefined;
  private dirtyFrom = 0;

  constructor(private readonly workspaceRoot: string) {}

  get length(): number {
    return this.items.length;
  }

  push(item: TranscriptItem): number {
    this.items.push(item);
    this.markDirty(this.items.length - 1);
    return this.items.length - 1;
  }

  replace(index: number, item: TranscriptItem): void {
    if (index < 0 || index >= this.items.length) return;
    this.items[index] = item;
    this.markDirty(index);
  }

  clear(): void {
    this.items = [];
    this.flat = undefined;
    this.dirtyFrom = 0;
  }

  render(cols: number): readonly string[] {
    if (this.flat?.cols !== cols) {
      this.flat = { cols, lines: [], starts: [] };
      this.dirtyFrom = 0;
    }
    const flat = this.flat;
    const from = Math.min(this.dirtyFrom, flat.starts.length);
    flat.lines.length = flat.starts[from] ?? flat.lines.length;
    flat.starts.length = from;

    for (let i = from; i < this.items.length; i++) {
      flat.starts.push(flat.lines.length);
      const item = this.items[i] as TranscriptItem;
      const lines = this.renderItem(item, cols);
      if (lines.length === 0) continue;
      const prev = this.lastVisible(i, cols);
      if (prev && !(isToolLike(prev) && isToolLike(item))) flat.lines.push("");
      flat.lines.push(...lines);
    }
    this.dirtyFrom = this.items.length;
    return flat.lines;
  }

  private lastVisible(before: number, cols: number): TranscriptItem | undefined {
    for (let i = before - 1; i >= 0; i--) {
      const item = this.items[i] as TranscriptItem;
      if (this.renderItem(item, cols).length > 0) return item;
    }
    return undefined;
  }

  private markDirty(index: number): void {
    this.dirtyFrom = Math.min(this.dirtyFrom, index);
  }

  private renderItem(item: TranscriptItem, cols: number): readonly string[] {
    let byWidth = this.cache.get(item);
    const hit = byWidth?.get(cols);
    if (hit) return hit;
    const lines = renderItem(item, cols, this.workspaceRoot);
    if (!byWidth) {
      byWidth = new Map();
      this.cache.set(item, byWidth);
    }
    if (byWidth.size >= MAX_CACHED_WIDTHS) byWidth.clear();
    byWidth.set(cols, lines);
    return lines;
  }
}

function isToolLike(item: TranscriptItem): boolean {
  return item.kind === "tool" || item.kind === "change";
}

export function renderItem(item: TranscriptItem, cols: number, workspaceRoot: string): string[] {
  switch (item.kind) {
    case "banner":
      return renderBanner(item, cols);
    case "warning":
      return wrapHanging(`${ansi.yellow("!")} ${ansi.muted(item.text)}`, cols, 2);
    case "user":
      return renderUserBar(item.text, cols);
    case "reasoning":
      return renderReasoning(item.text, cols);
    case "tool":
      return renderTool(item, cols, workspaceRoot);
    case "change":
      return formatFileChange(item.change, cols);
    case "reply": {
      const md = renderMarkdown(item.markdown, { workspaceRoot, cols });
      return md === "" ? [] : md.split("\n");
    }
    case "notice":
      return wrapHanging(`${toneGlyph(item.tone)} ${ansi.muted(item.text)}`, cols, 2);
    case "block":
      return item.lines.flatMap((line) => wrapHanging(line, cols, 0));
  }
}

function renderBanner(item: Extract<TranscriptItem, { kind: "banner" }>, cols: number): string[] {
  const logo = [
    `${ansi.brandBold("█▀█")} ${ansi.accentBold("▀")}`,
    `${ansi.brandBold("▀▀█")} ${ansi.accentBold("█")}`,
    `${ansi.brandBold("▀▀▀")} ${ansi.accentBold("▀")}`,
  ];
  const width = Math.max(8, cols - BANNER_INDENT - PAD.length);
  const meta = [
    truncateEnd(`${ansi.bold("Sift")} ${ansi.muted("·")} ${ansi.accent(item.model)}`, width),
    workspaceRow(item.workspaceAbs, item.workspaceLabel, item.branch, width),
    truncateEnd(ansi.muted("esc interrupt · ctrl+c clear/exit · / commands"), width),
  ];
  const lines = logo.map((l, i) => `${PAD}${l}   ${meta[i]}`);
  if (item.contextFile) {
    const link = fileLink(
      path.join(item.workspaceAbs, item.contextFile.name),
      item.contextFile.name,
    );
    lines.push("", `${PAD}${ansi.amber("[Context]")} ${link}`);
  }
  return lines;
}

function renderUserBar(text: string, cols: number): string[] {
  const barWidth = Math.max(8, cols - PAD.length * 2);
  const inner = Math.max(4, barWidth - 4);
  const rows = text
    .split("\n")
    .flatMap((line) =>
      Bun.stringWidth(line) <= inner
        ? [line]
        : Bun.wrapAnsi(line, inner, { hard: true, wordWrap: true }).split("\n"),
    );
  return rows.map(
    (row, i) => `${PAD}${ansi.userPromptBar(`${i === 0 ? " ❯ " : "   "}${row} `, barWidth)}`,
  );
}

function renderReasoning(text: string, cols: number): string[] {
  const width = Math.max(8, cols - 6);
  const wrapped = text
    .trim()
    .split("\n")
    .flatMap((line) =>
      line === "" ? [""] : Bun.wrapAnsi(line, width, { hard: true, wordWrap: true }).split("\n"),
    );
  if (wrapped.length === 1 && wrapped[0] === "") return [];
  const shown =
    wrapped.length > MAX_REASONING_LINES
      ? [
          `… (${wrapped.length - MAX_REASONING_LINES} earlier lines)`,
          ...wrapped.slice(-MAX_REASONING_LINES),
        ]
      : wrapped;
  return shown.map(
    (line) => `${PAD}${ansi.subtle("│")} ${line === "" ? "" : ansi.reasoning(line)}`,
  );
}

function renderTool(
  item: Extract<TranscriptItem, { kind: "tool" }>,
  cols: number,
  workspaceRoot: string,
): string[] {
  const arg = formatToolArg(item.name, item.arg, workspaceRoot);
  const head = `${item.error ? ansi.red("✗") : ansi.green("✓")} ${ansi.teal(item.name)}${arg ? ` ${arg}` : ""}  ${ansi.muted(formatElapsed(item.durationMs))}`;
  const lines = wrapHanging(head, cols, 2);
  if (item.error) lines.push(...wrapHanging(`  ${ansi.red(item.error)}`, cols, 4));
  return lines;
}

function formatToolArg(name: string, arg: string | undefined, workspaceRoot: string): string {
  if (!arg) return "";
  if (FILE_TOOLS.has(name)) return fileLink(path.resolve(workspaceRoot, arg), arg);
  if (name === "bash") return ansi.inlineCode(arg);
  return ansi.muted(arg);
}

function toneGlyph(tone: Tone): string {
  switch (tone) {
    case "ok":
      return ansi.green("✓");
    case "warn":
      return ansi.yellow("⚠");
    case "error":
      return ansi.red("✗");
    case "info":
      return ansi.accent("•");
  }
}

/** Wrap one styled line inside the 2-col padding; continuation rows indent by `hang` more columns. */
function wrapHanging(line: string, cols: number, hang: number): string[] {
  const lead = /^ */.exec(line)?.[0].length ?? 0;
  const content = line.slice(lead);
  const indent = PAD.length + lead;
  const width = Math.max(8, cols - indent - PAD.length - hang);
  const first = Math.max(8, cols - indent - PAD.length);
  if (!content.includes("\n") && Bun.stringWidth(content) <= first)
    return [`${" ".repeat(indent)}${content}`];
  const rows = closeRowStyles(
    Bun.wrapAnsi(content, width, { hard: true, wordWrap: true }).split("\n"),
  );
  return rows.map((row, i) => `${" ".repeat(i === 0 ? indent : indent + hang)}${row}`);
}

export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  return secs < 60 ? `${secs.toFixed(1)}s` : `${Math.floor(secs / 60)}m${Math.round(secs % 60)}s`;
}
