import { z } from "zod";
import { ToolError } from "./errors";
import { defineTool, type ToolContext } from "./registry";
import { statIfExists, decodeUtf8, hasBom, BOM, writeText } from "./text_file";

const ENCODER = new TextEncoder();
const MAX_LISTED_LINES = 10;
const MAX_HINT_LINES = 12;
const MAX_HINT_WIDTH = 200;
const MIN_APPLIED_LENGTH = 20;
const VOTES = /[\p{L}\p{N}]/u;

export class EditFileError extends ToolError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EditFileError";
  }
}

export type Replacement = { index: number; length: number; text: string };
export const EditFileArgs = z.object({
  path: z.string().min(1),
  old_string: z.string().min(1),
  new_string: z.string(),
});

export type EditFileArgs = z.infer<typeof EditFileArgs>;

export const editFileTool = defineTool({
  name: "edit_file",
  description:
    "Replace one exact occurrence of old_string in a file with new_string. " +
    "old_string must match exactly once, including whitespace and indentation; otherwise the file is left unchanged and the error says why. " +
    "Copy old_string from read_file output without the line-number prefix (the number and the tab). " +
    "Editing needs a read_file of that file earlier in the session and fails if the file changed since. " +
    "Use this instead of running 'sed' or 'perl' through bash. " +
    "Paths are relative to the working directory and cannot venture outside it.",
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
  const bytes = await file.bytes();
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

  const withBOM = hasBom(bytes) ? BOM + updated : updated;
  const encoded = ENCODER.encode(withBOM);
  await writeText(ctx, abs, rel, encoded, "edit_file", EditFileError);
  const line = view.slice(0, start).split("\n").length;
  return `edited ${rel} (line ${line})`;
}

export function findOccurrences(haystack: string, needle: string): number[] {
  const starts: number[] = [];
  if (needle === "") {
    return starts;
  }
  let instance = haystack.indexOf(needle);
  while (instance !== -1) {
    starts.push(instance);
    instance = haystack.indexOf(needle, instance + 1);
  }
  return starts;
}

function toLf(s: string): string {
  return s.replace(/\r\n/g, "\n");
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

export function applyReplacements(original: string, replacements: Replacement[]): string {
  let cursor = 0;
  let result = "";
  for (const r of replacements) {
    const start = toOriginal(original, r.index);
    const end = toOriginal(original, r.index + r.length);
    const ending = lineEndingAt(original, start);

    result += original.slice(cursor, start) + r.text.replaceAll("\n", ending);
    cursor = end;
  }
  return result + original.slice(cursor);
}

function toOriginal(original: string, viewIndex: number): number {
  let v = 0;
  for (let o = 0; o < original.length; o++) {
    if (v === viewIndex) {
      return o;
    }
    if (original[o] === "\r" && original[o + 1] === "\n") {
      continue;
    }
    v += 1;
  }
  return original.length;
}

function splitLines(s: string): string[] {
  const lines = s.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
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
  return `edit_file: old_string matches ${matches.length} times in ${rel} (lines ${listed}${more}); add surrounding lines to make it unique`;
}

function notFoundMessage(rel: string, view: string, oldLf: string, newLf: string): string {
  const base = `edit_file: old_string not found in ${rel}; it must match exactly, including whitespace and indentation`;
  const oldLines = splitLines(oldLf);
  if (oldLines.every((l) => /^\d+\t/.test(l))) {
    return `${base}; remove the line-number prefixes read_file adds (like "12\\t")`;
  }
  if (newLf.trim().length >= MIN_APPLIED_LENGTH && view.includes(newLf)) {
    return `${base}; new_string is already in the file, so this edit may already be applied`;
  }
  const closest = closestLines(view, oldLines);
  return closest === ""
    ? `${base}; read it again with read_file`
    : `${base}; read it again with read_file. Closest lines:\n${closest}`;
}

function closestLines(view: string, oldLines: string[]): string {
  const fileLines = splitLines(view);
  const have = fileLines.map(normalize);
  const want = oldLines.map(normalize);
  const votes = want.map((l) => VOTES.test(l));
  const voters = votes.filter(Boolean).length;
  if (voters === 0) return "";

  let best = { agree: 0, first: -1, last: -1 };
  for (let s = 0; s < have.length; s++) {
    let agree = 0;
    let first = -1;
    let last = -1;
    for (let i = 0; i < want.length && s + i < have.length; i++) {
      if (have[s + i] !== want[i]) continue;
      if (first === -1) first = s + i;
      last = s + i;
      if (votes[i]) agree++;
    }
    if (agree > best.agree) best = { agree, first, last };
  }
  if (best.agree === 0 || best.agree * 2 < voters) return "";

  const end = Math.min(best.last + 1, best.first + MAX_HINT_LINES);
  return fileLines
    .slice(best.first, end)
    .map((line, i) => {
      const shown = line.length > MAX_HINT_WIDTH ? `${line.slice(0, MAX_HINT_WIDTH)}…` : line;
      return `${best.first + i + 1}\t${shown}`;
    })
    .join("\n");
}
