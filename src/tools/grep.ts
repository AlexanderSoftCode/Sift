import type { Stats } from "node:fs";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ToolError } from "./errors";
import { compileGlob, escapeGlob, typePrefilter } from "./glob-match";
import { defineTool } from "./registry";
import { RG_TIMEOUT_MS, runRipgrep } from "./ripgrep";
import type { Workspace } from "./workspace";

const MAX_RESULTS = 100;
const MAX_CONTEXT = 10;
const MAX_COLUMNS = 500;
const MAX_CONTENT_CHARS = 20_000;
const NARROW_HINT = "narrow pattern, path or glob";

export class GrepError extends ToolError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GrepError";
  }
}

export const GrepArgs = z.object({
  pattern: z.string().min(1).describe("Regular expression, in ripgrep (Rust regex) syntax"),
  path: z
    .string()
    .optional()
    .describe(
      "File or directory to search, relative to the working directory (defaults to working directory)",
    ),
  glob: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Only search files matching this glob; bare names match at any depth, paths with `/` match " +
        "from the search directory (e.g. '*.ts', 'src/**/*.test.ts'); only when `path` is a directory",
    ),
  output_mode: z
    .enum(["files_with_matches", "count", "content"])
    .optional()
    .describe(
      "'files_with_matches' (default) lists matching files, 'count' gives matching lines per file, " +
        "'content' shows matching lines with line numbers",
    ),
  context: z
    .int()
    .min(0)
    .max(MAX_CONTEXT)
    .optional()
    .describe(
      `Lines of context before and after each match; content mode only (max ${MAX_CONTEXT})`,
    ),
  case_insensitive: z.boolean().optional().describe("Ignore case when matching (default false)"),
});

export type GrepArgs = z.infer<typeof GrepArgs>;

export function createGrepTool(rgPath: string) {
  return defineTool({
    name: "grep",
    description:
      "Search file contents with a regular expression. " +
      "Paths are relative to the working directory and sorted by path. " +
      "Glob matching is case-insensitive. " +
      "Directory searches respect .gitignore and skip .git and binary files; hidden files are included. " +
      "A file named in `path` is always searched. " +
      `Long lines are cut at ${MAX_COLUMNS} characters. ` +
      "Results are capped; when truncated, narrow `pattern`, `path` or `glob`. " +
      "Use this instead of running 'grep' or 'rg' through bash.",
    args: GrepArgs,
    execute: (ctx, args) => executeGrep(rgPath, ctx.ws, args, ctx.signal),
    parallel: true,
  });
}

export async function executeGrep(
  rgPath: string,
  ws: Workspace,
  args: GrepArgs,
  signal?: AbortSignal,
): Promise<string> {
  const mode = args.output_mode ?? "files_with_matches";
  if (args.pattern.includes("\0")) {
    throw new GrepError("grep: pattern contains a null byte");
  }
  if (args.glob?.startsWith("!")) {
    throw new GrepError(
      "grep: glob cannot start with '!'; to exclude files, narrow glob or path instead",
    );
  }
  if (args.glob?.includes("\0")) {
    throw new GrepError("grep: glob contains a null byte");
  }
  if (args.context && mode !== "content") {
    throw new GrepError("grep: context only applies to output_mode 'content'");
  }

  const { abs, rel } = await ws.resolve(args.path ?? ".");

  let info: Stats;
  try {
    info = await Bun.file(abs).stat();
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new GrepError(`grep: path not found: ${rel}`, { cause: err });
    }
    throw err;
  }

  const isDir = info.isDirectory();
  if (!isDir && !info.isFile()) {
    throw new GrepError(`grep: ${rel} is not a file or directory`);
  }
  if (args.glob !== undefined && !isDir) {
    throw new GrepError(`grep: glob only applies to a directory, but ${rel} is a file; drop glob`);
  }
  try {
    await access(abs, isDir ? constants.R_OK | constants.X_OK : constants.R_OK);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "EACCES") {
      throw new GrepError(`grep: permission denied: ${rel}`, { cause: err });
    }
    throw err;
  }

  // A single file is selected with an anchored glob from its folder rather than passed as a
  // path: rg searches named paths in a different binary mode, which would list binary files.
  const cwd = isDir ? abs : path.dirname(abs);
  const base = isDir ? rel : path.dirname(rel);
  const fileArgs = isDir ? [] : ["--max-depth=1", `--glob=/${escapeGlob(path.basename(abs))}`];
  // The include glob is matched here, not passed as --glob: rg overrides beat .gitignore.
  const globArgs = args.glob ? [`--pre-glob=${args.glob}`, ...typePrefilter(args.glob)] : [];

  const result = await runRipgrep(
    rgPath,
    [
      "--null",
      "--with-filename",
      "--color=never",
      "--crlf",
      ...modeArgs(mode, args.context),
      ...(args.case_insensitive ? ["--ignore-case"] : []),
      ...fileArgs,
      ...globArgs,
      "-e",
      args.pattern,
    ],
    cwd,
    RG_TIMEOUT_MS,
    signal,
  );

  if (result.kind === "error") {
    throw new GrepError(`grep: ${result.stderr.replace(/^rg: /gm, "").trim()}`);
  }
  if (result.kind === "timeout") {
    throw new GrepError(`grep: search timed out after ${RG_TIMEOUT_MS / 1000}s; ${NARROW_HINT}`);
  }

  const stdout = result.kind === "ok" ? result.stdout : "";
  const included = args.glob ? compileGlob(args.glob) : () => true;
  const display = (file: string) => path.join(base, file);

  let output: string | undefined;
  if (mode === "files_with_matches") {
    const files = stdout.split("\0").filter((file) => file !== "" && included(file));
    output = formatFiles(files.sort(byPath), display);
  } else if (mode === "count") {
    const counts = parseCounts(stdout).filter((entry) => included(entry.file));
    output = formatCounts(
      counts.sort((a, b) => byPath(a.file, b.file)),
      display,
    );
  } else {
    const hits = parseContent(stdout).filter((entry) => included(entry.file));
    output = formatContent(
      hits.sort((a, b) => byPath(a.file, b.file)),
      display,
      args.context ?? 0,
    );
  }
  return output ?? `[no matches for '${args.pattern}' in ${rel}]`;
}

type Mode = NonNullable<GrepArgs["output_mode"]>;

interface Line {
  number: number;
  match: boolean;
  text: string;
}

interface FileLines {
  file: string;
  lines: Line[];
}

function modeArgs(mode: Mode, context: number | undefined): string[] {
  if (mode === "files_with_matches") return ["--files-with-matches"];
  if (mode === "count") return ["--count"];
  return [
    "--line-number",
    `--max-columns=${MAX_COLUMNS}`,
    "--max-columns-preview",
    ...(context ? [`--context=${context}`] : []),
  ];
}

function byPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function outputLines(stdout: string): string[] {
  return stdout.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function parseCounts(stdout: string): { file: string; count: number }[] {
  const counts: { file: string; count: number }[] = [];
  for (const line of outputLines(stdout)) {
    const sep = line.indexOf("\0");
    if (sep === -1) continue;
    counts.push({ file: line.slice(0, sep), count: Number(line.slice(sep + 1)) });
  }
  return counts;
}

function parseContent(stdout: string): FileLines[] {
  const files = new Map<string, Line[]>();
  for (const line of outputLines(stdout)) {
    const sep = line.indexOf("\0");
    if (sep === -1) continue;
    const head = /^(\d+)([:-])/.exec(line.slice(sep + 1));
    if (!head) continue;
    const file = line.slice(0, sep);
    const lines = files.get(file) ?? [];
    lines.push({
      number: Number(head[1]),
      match: head[2] === ":",
      text: line.slice(sep + 1 + head[0].length),
    });
    files.set(file, lines);
  }
  return [...files].map(([file, lines]) => ({ file, lines }));
}

function formatFiles(files: string[], display: (file: string) => string): string | undefined {
  if (files.length === 0) return undefined;
  const shown = files.slice(0, MAX_RESULTS).map(display);
  if (files.length > MAX_RESULTS) {
    shown.push(`[showing ${MAX_RESULTS} of ${files.length} files; ${NARROW_HINT}]`);
  }
  return shown.join("\n");
}

function formatCounts(
  counts: { file: string; count: number }[],
  display: (file: string) => string,
): string | undefined {
  if (counts.length === 0) return undefined;
  const shown = counts.slice(0, MAX_RESULTS).map(({ file, count }) => `${display(file)}:${count}`);
  if (counts.length > MAX_RESULTS) {
    shown.push(`[showing ${MAX_RESULTS} of ${counts.length} files; ${NARROW_HINT}]`);
  }
  return shown.join("\n");
}

function formatContent(
  files: FileLines[],
  display: (file: string) => string,
  context: number,
): string | undefined {
  if (files.length === 0) return undefined;
  const total = files.reduce((sum, f) => sum + f.lines.filter((line) => line.match).length, 0);
  const blocks: string[] = [];
  let size = 0;
  let shown = 0;
  let full = false;

  for (const { file, lines } of files) {
    const out: string[] = [];
    let end = -1;
    for (let i = 0; i < lines.length && !full; i++) {
      if (!lines[i]?.match) continue;
      const last = trailingEnd(lines, i, context);
      const add = out.length === 0 ? [display(file)] : [];
      for (let k = end + 1; k <= last; k++) {
        const line = lines[k] as Line;
        const prev = lines[k - 1];
        if (context > 0 && prev && line.number > prev.number + 1) add.push("--");
        add.push(`${line.number}${line.match ? ":" : "-"}${line.text}`);
      }
      const joiner = out.length > 0 ? 1 : blocks.length > 0 ? 2 : 0;
      const cost = joiner + add.join("\n").length;
      if (size + cost > MAX_CONTENT_CHARS) {
        full = true;
        break;
      }
      out.push(...add);
      size += cost;
      end = last;
      shown++;
      full = shown === MAX_RESULTS;
    }
    if (out.length > 0) blocks.push(out.join("\n"));
    if (full) break;
  }

  if (total > shown) {
    blocks.push(
      `[showing ${shown} of ${total} matching lines in ${files.length} files; ${NARROW_HINT}]`,
    );
  }
  return blocks.join("\n\n");
}

function trailingEnd(lines: Line[], match: number, context: number): number {
  let end = match;
  while (end - match < context) {
    const next = lines[end + 1];
    if (!next || next.match || next.number !== (lines[end] as Line).number + 1) break;
    end++;
  }
  return end;
}
