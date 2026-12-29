import { z } from "zod";
import { ToolError } from "./errors";
import { defineTool, type ToolContext } from "./registry";
import {
  BOM,
  decodeUtf8,
  describeBytes,
  hasBom,
  readBytes,
  statIfExists,
  writeText,
} from "./text_file";

const ENCODER = new TextEncoder();
const MAX_LISTED_LINES = 10;
const MAX_HINT_LINES = 12;
const MAX_HINT_LINE_CHARS = 200;
const MIN_APPLIED_CHARS = 20;
const VOTES = /[\p{L}\p{N}]/u;

export class EditFileError extends ToolError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EditFileError";
  }
}

export const EditFileArgs = z.object({
  path: z.string().min(1),
  old_string: z
    .string()
    .min(1)
    .describe("Exact text to replace, as read_file shows it but without its line-number prefixes"),
  new_string: z.string().describe("Replacement text; empty deletes old_string"),
});

export type EditFileArgs = z.infer<typeof EditFileArgs>;

export type Replacement = { index: number; length: number; text: string };

export const editFileTool = defineTool({
  name: "edit_file",
  description:
    "Replace one exact occurrence of old_string with new_string in an existing file. " +
    "old_string must match exactly once, including whitespace and indentation; add surrounding lines to make it unique. " +
    "Otherwise the file is left unchanged and the error says why. " +
    "Copy old_string from read_file output without the line-number prefix (the number and the tab). " +
    "Editing needs a read_file of that file earlier in the session and fails if the file changed since. " +
    "Use write_file to create files. " +
    "Use this instead of running 'sed' or 'perl' through bash.",
  args: EditFileArgs,
  execute: executeEditFile,
});

export async function executeEditFile(ctx: ToolContext, args: EditFileArgs): Promise<string> {
  const { abs, rel } = await ctx.ws.resolve(args.path);
  const oldLf = toLf(args.old_string);
  const newLf = toLf(args.new_string);
  if (oldLf === newLf) {
    throw new EditFileError("edit_file: old_string and new_string are the same; nothing to change");
  }

  const file = Bun.file(abs);
  const info = await statIfExists(file);
  if (!info) {
    throw new EditFileError(`edit_file: ${rel} does not exist; use write_file to create it`);
  }
  if (!info.isFile()) {
    throw new EditFileError(`edit_file: ${rel} is not a file`);
  }
  const state = ctx.reads.check(abs, info);
  if (state === "unread") {
    throw new EditFileError(
      `edit_file: ${rel} has not been read; read it with read_file before editing it`,
    );
  }
  if (state === "stale") {
    throw new EditFileError(
      `edit_file: ${rel} changed since it was last read; read it again before editing it`,
    );
  }

  const bytes = await readBytes(file, rel, "edit_file", EditFileError);
  const original = decodeUtf8(bytes, rel, "edit_file", EditFileError);
  const view = toLf(original);
  const matches = findOccurrences(view, oldLf);
  const start = matches[0];
  if (start === undefined) {
    throw new EditFileError(notFoundMessage(rel, view, oldLf, newLf));
  }
  if (matches.length > 1) {
    throw new EditFileError(multipleMatchesMessage(rel, view, matches));
  }

  const updated = applyReplacements(original, [
    { index: start, length: oldLf.length, text: newLf },
  ]);
  const encoded = ENCODER.encode(hasBom(bytes) ? BOM + updated : updated);
  await writeText(ctx, abs, rel, encoded, "edit_file", EditFileError);
  const startLine = lineAt(view, start);
  ctx.onFileChange?.({
    path: rel,
    absPath: abs,
    kind: "edit",
    ...describeBytes(bytes, encoded),
    startLine,
  });
  return `edited ${rel} (line ${startLine})`;
}

export function findOccurrences(haystack: string, needle: string): number[] {
  const starts: number[] = [];
  if (needle === "") return starts;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) {
    starts.push(i);
  }
  return starts;
}

// Replacements must be sorted by index and must not overlap.
export function applyReplacements(original: string, replacements: readonly Replacement[]): string {
  let crlfBefore = 0;
  let nextCrlf = original.indexOf("\r\n");
  const toOriginal = (viewIndex: number): number => {
    while (nextCrlf !== -1 && nextCrlf - crlfBefore < viewIndex) {
      crlfBefore++;
      nextCrlf = original.indexOf("\r\n", nextCrlf + 2);
    }
    return viewIndex + crlfBefore;
  };

  const parts: string[] = [];
  let cursor = 0;
  for (const r of replacements) {
    const start = toOriginal(r.index);
    parts.push(original.slice(cursor, start));
    const ending = lineEndingAt(original, start);
    parts.push(ending === "\n" ? r.text : r.text.replaceAll("\n", ending));
    cursor = toOriginal(r.index + r.length);
  }
  parts.push(original.slice(cursor));
  return parts.join("");
}

function lineEndingAt(original: string, start: number): "\n" | "\r\n" {
  let nl = original.indexOf("\n", start);
  if (nl === -1) {
    nl = original.lastIndexOf("\n", start);
  }
  if (nl === -1) {
    return "\n";
  }
  return original[nl - 1] === "\r" ? "\r\n" : "\n";
}

function toLf(s: string): string {
  return s.replaceAll("\r\n", "\n");
}

function lineAt(view: string, index: number): number {
  let line = 1;
  for (let i = view.indexOf("\n"); i !== -1 && i < index; i = view.indexOf("\n", i + 1)) {
    line++;
  }
  return line;
}

function normalize(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function multipleMatchesMessage(rel: string, view: string, matches: number[]): string {
  const lines: number[] = [];
  let line = 1;
  let pos = 0;
  for (const m of matches) {
    for (; pos < m; pos++) if (view.charCodeAt(pos) === 10) line++;
    if (lines.at(-1) !== line) lines.push(line);
  }
  const listed = lines.slice(0, MAX_LISTED_LINES).join(", ");
  const more = lines.length > MAX_LISTED_LINES ? ", …" : "";
  return (
    `edit_file: old_string matches ${matches.length} times in ${rel} (lines ${listed}${more}); ` +
    "add surrounding lines to make it unique"
  );
}

function notFoundMessage(rel: string, view: string, oldLf: string, newLf: string): string {
  const base = `edit_file: old_string not found in ${rel}; it must match exactly, including whitespace and indentation`;
  if (hasLinePrefixes(oldLf)) {
    return `${base}; remove the line-number prefixes read_file adds (like "12\\t")`;
  }
  const closest = closestLines(view, oldLf);
  const hint =
    newLf.trim().length >= MIN_APPLIED_CHARS && view.includes(newLf)
      ? "new_string is already in the file, so this edit may already be applied"
      : "read it again with read_file";
  return closest === "" ? `${base}; ${hint}` : `${base}; ${hint}. Closest lines:\n${closest}`;
}

function hasLinePrefixes(oldLf: string): boolean {
  const lines = oldLf.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.length > 0 && lines.every((line) => /^\d+\t/.test(line));
}

function closestLines(view: string, oldLf: string): string {
  const fileLines = view.split("\n");
  const have = fileLines.map(normalize);
  const want = oldLf.split("\n").map(normalize);

  const positions = new Map<string, number[]>();
  have.forEach((k, i) => {
    if (!VOTES.test(k)) return;
    const found = positions.get(k);
    if (found) found.push(i);
    else positions.set(k, [i]);
  });

  const tally = new Map<number, number>();
  let voters = 0;
  want.forEach((k, offset) => {
    if (!VOTES.test(k)) return;
    voters++;
    for (const i of positions.get(k) ?? []) {
      tally.set(i - offset, (tally.get(i - offset) ?? 0) + 1);
    }
  });

  let shift = 0;
  let agree = 0;
  for (const [s, c] of tally) {
    if (c > agree || (c === agree && s < shift)) {
      shift = s;
      agree = c;
    }
  }
  if (agree === 0 || agree * 2 < voters) return "";

  let first: number | undefined;
  let last = -1;
  want.forEach((k, offset) => {
    const i = shift + offset;
    if (k === "" || i < 0 || i >= have.length || have[i] !== k) return;
    first ??= i;
    last = i;
  });
  if (first === undefined) return "";

  const from = first;
  const to = Math.min(last + 1, from + MAX_HINT_LINES);
  return fileLines
    .slice(from, to)
    .map((line, i) => {
      const shown =
        line.length > MAX_HINT_LINE_CHARS ? `${line.slice(0, MAX_HINT_LINE_CHARS)}…` : line;
      return `${from + i + 1}\t${shown}`;
    })
    .join("\n");
}
