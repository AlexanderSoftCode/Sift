import type { FileChange } from "../../tools/registry";
import { computeDiff, type DiffLine } from "../diff";

const RESET = "\x1b[0m";
const NBSP = "\u00a0";
const OSC8_CLOSE = "\x1b]8;;\x07";
const STYLE_OR_LINK = /\p{Cc}\[[\d;]*m|\p{Cc}\]8;\P{Cc}*\p{Cc}/gu;

export const ansi = {
  reset: RESET,
  bold: (s: string) => `\x1b[1m${s}${RESET}`,
  dim: (s: string) => `\x1b[2m${s}${RESET}`,
  italic: (s: string) => `\x1b[3m${s}${RESET}`,
  underline: (s: string) => `\x1b[4m${s}${RESET}`,
  strikethrough: (s: string) => `\x1b[9m${s}${RESET}`,

  // Cohesive dark-terminal palette (Tokyo Night / Pi / Claude Code aesthetic)
  accent: (s: string) => `\x1b[38;5;75m${s}${RESET}`,
  accentBold: (s: string) => `\x1b[1;38;5;75m${s}${RESET}`,
  brand: (s: string) => `\x1b[38;5;209m${s}${RESET}`,
  brandBold: (s: string) => `\x1b[1;38;5;209m${s}${RESET}`,
  teal: (s: string) => `\x1b[38;5;80m${s}${RESET}`,
  amber: (s: string) => `\x1b[38;5;215m${s}${RESET}`,
  muted: (s: string) => `\x1b[38;5;244m${s}${RESET}`,
  subtle: (s: string) => `\x1b[38;5;239m${s}${RESET}`,
  bright: (s: string) => `\x1b[38;5;253m${s}${RESET}`,
  green: (s: string) => `\x1b[38;2;134;239;172m${s}${RESET}`,
  red: (s: string) => `\x1b[38;2;252;165;165m${s}${RESET}`,
  yellow: (s: string) => `\x1b[38;5;221m${s}${RESET}`,

  /** Greyed-out italic styling for streaming reasoning / thinking tokens. */
  reasoning: (s: string) => `\x1b[2;3;38;5;245m${s}${RESET}`,

  /** Highlighted inline pill for backtick commands / code spans. */
  inlineCode: (s: string) => `\x1b[48;5;236;38;5;215m${s}${RESET}`,

  /** Subtle surface strip for committed user prompts (like Claude Code). */
  userPromptBar: (s: string, width: number) => {
    const pad = Math.max(0, width - Bun.stringWidth(s));
    return `\x1b[48;5;235;38;5;255m${s}${" ".repeat(pad)}${RESET}`;
  },

  /** Selected row highlight in the slash-command popup. */
  menuSelected: (s: string) => `\x1b[1;38;5;75m${s}${RESET}`,
} as const;

/** Shorten a styled line to `width` cells, ending in "…" when it had to be cut. */
export function truncateEnd(line: string, width: number): string {
  if (Bun.stringWidth(line) <= width) return line;
  const room = Math.max(0, width - 1);
  let cut = Bun.sliceAnsi(line, 0, room);
  // Bun includes a wide glyph that starts in the last cell.
  if (Bun.stringWidth(cut) > room) cut = Bun.sliceAnsi(line, 0, Math.max(0, room - 1));
  return `${cut}${RESET}${line.includes("\x1b]8;") ? OSC8_CLOSE : ""}…`;
}

/** Shorten plain text to `width` cells by replacing its middle with "…", keeping both ends of a path. */
export function truncateMiddle(text: string, width: number): string {
  const total = Bun.stringWidth(text);
  if (total <= width) return text;
  if (width < 3) return truncateEnd(text, width);
  let tail = Math.floor((width - 1) / 2);
  let head = width - 1 - tail;
  for (;;) {
    const out = `${Bun.sliceAnsi(text, 0, head)}…${Bun.sliceAnsi(text, total - tail)}`;
    if (Bun.stringWidth(out) <= width || head + tail === 0) return out;
    if (head >= tail) head--;
    else tail--;
  }
}

/** The workspace path and branch as one row of at most `width` cells; a long path loses its middle. */
export function workspaceRow(
  absPath: string,
  label: string,
  branch: string | undefined,
  width: number,
): string {
  const suffix = branch ? ` (${branch})` : "";
  const room = Math.max(8, width - Bun.stringWidth(suffix));
  const row = `${fileLink(absPath, truncateMiddle(label, room))}${suffix ? ansi.muted(suffix) : ""}`;
  return truncateEnd(row, width);
}

/** Wrap text in an OSC 8 terminal hyperlink (clickable in Ghostty, Zed, VS Code, iTerm2, etc.). */
export function osc8Link(url: string, label: string): string {
  return `\x1b]8;;${url}\x07${label}\x1b]8;;\x07`;
}

/** Build a `file://` URL from an absolute filesystem path, preserving `/` separators. */
export function toFileUrl(absPath: string): string {
  const encoded = absPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `file://${encoded.startsWith("/") ? encoded : `/${encoded}`}`;
}

/** Render a clickable file path link (with optional `:line` suffix for IDE jump-to-line). */
export function fileLink(absPath: string, label: string, line?: number): string {
  const shown = line !== undefined && line > 0 ? `${label}:${line}` : label;
  return osc8Link(toFileUrl(absPath), ansi.teal(ansi.underline(shown)));
}

/** Format a FileChange (from edit_file or write_file) as colored diff lines with green/red highlights. */
export function formatFileChange(change: FileChange, maxCols: number, maxLines = 24): string[] {
  const diff = computeDiff(change.before, change.after, 2);
  const badge =
    change.kind === "create"
      ? ansi.green("created")
      : change.kind === "overwrite"
        ? ansi.amber("overwrote")
        : ansi.accent("edited");
  const link = fileLink(change.absPath, change.path, change.startLine);
  const stats = [
    diff.added > 0 ? ansi.green(`+${diff.added}`) : "",
    diff.removed > 0 ? ansi.red(`-${diff.removed}`) : "",
  ]
    .filter(Boolean)
    .join(" ");

  const out: string[] = [`  ${badge} ${link}${stats ? `  ${stats}` : ""}`];
  if (diff.hunks.length === 0) return out;

  const barWidth = Math.max(20, maxCols - 4);
  let maxLineNum = 1;
  for (const hunk of diff.hunks) {
    for (const line of hunk.lines) {
      if (line.oldLine && line.oldLine > maxLineNum) maxLineNum = line.oldLine;
      if (line.newLine && line.newLine > maxLineNum) maxLineNum = line.newLine;
    }
  }
  const numWidth = Math.max(3, String(maxLineNum).length);

  let rendered = 0;
  let shownLines = 0;
  let totalDiffLines = 0;
  for (const hunk of diff.hunks) totalDiffLines += hunk.lines.length;

  outer: for (let h = 0; h < diff.hunks.length; h++) {
    const hunk = diff.hunks[h];
    if (!hunk) continue;
    if (h > 0) {
      if (rendered + 1 >= maxLines) break;
      out.push(`  ${ansi.subtle(`${" ".repeat(numWidth)} ···`)}`);
      rendered++;
    }
    for (const line of hunk.lines) {
      let rows = renderDiffLine(line, numWidth, barWidth);
      if (rendered + rows.length > maxLines) {
        if (shownLines > 0) break outer;
        rows = rows.slice(0, maxLines);
      }
      out.push(...rows.map((row) => `  ${row}`));
      rendered += rows.length;
      shownLines++;
    }
  }

  const remaining = totalDiffLines - shownLines;
  if (remaining > 0) {
    out.push(`  ${ansi.muted(`… +${remaining} more diff line${remaining === 1 ? "" : "s"}`)}`);
  }

  return out;
}

/** One diff line as rows: the number on the first row only, the +/- sign and background on every row. */
function renderDiffLine(line: DiffLine, numWidth: number, barWidth: number): string[] {
  const num = line.kind === "remove" ? line.oldLine : (line.newLine ?? line.oldLine);
  const gutter = String(num ?? "").padStart(numWidth, " ");
  const blank = " ".repeat(numWidth);
  const contentMax = Math.max(8, barWidth - numWidth - 4);
  const rows = wrapCode(stripControl(line.text), contentMax);

  if (line.kind === "context") {
    return rows.map(
      (row, i) => `${ansi.subtle(` ${i === 0 ? gutter : blank}  `)} ${ansi.muted(row)}`,
    );
  }
  const [bg, numFg, signFg, textFg, sign] =
    line.kind === "add"
      ? ["48;2;18;54;32", "38;2;110;210;145", "1;38;2;134;239;172", "38;2;187;247;208", "+"]
      : ["48;2;64;22;28", "38;2;215;125;135", "1;38;2;252;165;165", "38;2;254;205;211", "-"];
  return rows.map((row, i) => {
    const pad = Math.max(0, barWidth - numWidth - 4 - Bun.stringWidth(row));
    return `\x1b[${bg}m\x1b[${numFg}m ${i === 0 ? gutter : blank} \x1b[${signFg}m${sign}\x1b[22m \x1b[${textFg}m${row}${" ".repeat(pad)}${RESET}`;
  });
}

/** Wrap at spaces (mid-word only for words longer than a row), keeping the first row's indentation. */
export function wrapCode(text: string, width: number): string[] {
  if (Bun.stringWidth(text) <= width) return [text];
  const lead = /^ */.exec(text)?.[0].length ?? 0;
  return Bun.wrapAnsi(`${NBSP.repeat(lead)}${text.slice(lead)}`, width, {
    hard: true,
    wordWrap: true,
  })
    .split("\n")
    .map((row) => row.replaceAll(NBSP, " "));
}

/**
 * Close the styles and link still open at the end of each row and reopen them on the next, so an
 * indent or erase-line between rows is not painted. Bun.wrapAnsi leaves 256-color codes open.
 */
export function closeRowStyles(rows: readonly string[]): string[] {
  const open = new Set<string>();
  let link = "";
  return rows.map((row) => {
    if (row === "") return row;
    const reopen = `${link}${[...open].join("")}`;
    for (const [seq] of row.matchAll(STYLE_OR_LINK)) {
      if (seq === RESET) open.clear();
      else if (seq.startsWith("\x1b]")) link = seq === OSC8_CLOSE ? "" : seq;
      else {
        open.delete(seq);
        open.add(seq);
      }
    }
    return `${reopen}${row}${open.size > 0 ? RESET : ""}${link === "" ? "" : OSC8_CLOSE}`;
  });
}

/** Expand tabs and drop control bytes, which have no cell width and would desync the screen. */
export function stripControl(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (ch === "\t") out += "  ";
    else if (ch === "\n" || (code >= 0x20 && code !== 0x7f)) out += ch;
  }
  return out;
}
