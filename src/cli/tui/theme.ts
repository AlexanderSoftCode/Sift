import type { FileChange } from "../../tools/registry";
import { computeDiff, type DiffLine } from "../diff";

const RESET = "\x1b[0m";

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

  const barWidth = Math.max(20, Math.min(maxCols - 4, 108));
  let maxLineNum = 1;
  for (const hunk of diff.hunks) {
    for (const line of hunk.lines) {
      if (line.oldLine && line.oldLine > maxLineNum) maxLineNum = line.oldLine;
      if (line.newLine && line.newLine > maxLineNum) maxLineNum = line.newLine;
    }
  }
  const numWidth = Math.max(3, String(maxLineNum).length);

  let rendered = 0;
  let totalDiffLines = 0;
  for (const hunk of diff.hunks) totalDiffLines += hunk.lines.length;

  for (let h = 0; h < diff.hunks.length; h++) {
    const hunk = diff.hunks[h];
    if (!hunk) continue;
    if (h > 0 && rendered < maxLines) {
      out.push(`  ${ansi.subtle(`${" ".repeat(numWidth)} ···`)}`);
      rendered++;
    }
    for (const line of hunk.lines) {
      if (rendered >= maxLines) break;
      out.push(`  ${renderDiffLine(line, numWidth, barWidth)}`);
      rendered++;
    }
    if (rendered >= maxLines) break;
  }

  const remaining = totalDiffLines - rendered;
  if (remaining > 0) {
    out.push(`  ${ansi.muted(`… +${remaining} more diff line${remaining === 1 ? "" : "s"}`)}`);
  }

  return out;
}

function renderDiffLine(line: DiffLine, numWidth: number, barWidth: number): string {
  const num = line.kind === "remove" ? line.oldLine : (line.newLine ?? line.oldLine);
  const gutter = String(num ?? "").padStart(numWidth, " ");
  const expanded = line.text.replaceAll("\t", "  ");
  const prefixWidth = numWidth + 4; // ` 12 + `
  const contentMax = Math.max(8, barWidth - prefixWidth);
  const clipped = clipPlain(expanded, contentMax);

  if (line.kind === "add") {
    const body = ` ${gutter} + ${clipped}`;
    const pad = Math.max(0, barWidth - Bun.stringWidth(body));
    return `\x1b[48;2;18;54;32m\x1b[38;2;110;210;145m ${gutter} \x1b[1;38;2;134;239;172m+\x1b[22m \x1b[38;2;187;247;208m${clipped}${" ".repeat(pad)}${RESET}`;
  }
  if (line.kind === "remove") {
    const body = ` ${gutter} - ${clipped}`;
    const pad = Math.max(0, barWidth - Bun.stringWidth(body));
    return `\x1b[48;2;64;22;28m\x1b[38;2;215;125;135m ${gutter} \x1b[1;38;2;252;165;165m-\x1b[22m \x1b[38;2;254;205;211m${clipped}${" ".repeat(pad)}${RESET}`;
  }
  return `${ansi.subtle(` ${gutter}  `)} ${ansi.muted(clipped)}`;
}

function clipPlain(text: string, maxCols: number): string {
  if (Bun.stringWidth(text) <= maxCols) return text;
  if (maxCols <= 1) return "…";
  return `${Bun.sliceAnsi(text, 0, maxCols - 1)}…`;
}
