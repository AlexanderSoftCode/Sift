import type { Stats } from "node:fs";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ToolError } from "./errors";
import { defineTool } from "./registry";
import { RG_TIMEOUT_MS, runRipgrep } from "./ripgrep";
import type { Workspace } from "./workspace";

const MAX_RESULTS = 50;

export class GlobError extends ToolError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GlobError";
  }
}

export const GlobArgs = z.object({
  pattern: z
    .string()
    .min(1)
    .describe(
      "Glob pattern; bare names match at any depth, paths with `/` match " +
        "from the search directory (e.g. '*.test.ts', 'src/**/*.ts')",
    ),
  path: z
    .string()
    .optional()
    .describe(
      "Directory to search in, relative to the working directory (defaults to working directory)",
    ),
  limit: z
    .number()
    .int()
    .gt(0)
    .max(MAX_RESULTS)
    .optional()
    .describe(`Maximum entries returned (default and max ${MAX_RESULTS})`),
});

export type GlobArgs = z.infer<typeof GlobArgs>;

export function createGlobTool(rgPath: string) {
  return defineTool({
    name: "glob",
    description:
      "Find files by name or path pattern. " +
      "Returns paths relative to the working directory, most recently modified first. " +
      "Matching is case-insensitive. " +
      "Respects .gitignore and skips .git; hidden files are included. " +
      "Results are capped; when truncated, narrow `pattern` or `path`. " +
      "Use this instead of running 'find' or 'ls -R' through bash.",
    args: GlobArgs,
    execute: (ws, args) => executeGlob(rgPath, ws, args),
  });
}

export async function executeGlob(rgPath: string, ws: Workspace, args: GlobArgs): Promise<string> {
  if (args.pattern.startsWith("!")) {
    throw new GlobError(
      "glob: pattern cannot start with '!'; to exclude files, narrow pattern or path instead",
    );
  }
  if (args.pattern.includes("\0")) {
    throw new GlobError("glob: pattern contains a null byte");
  }

  const { abs, rel } = await ws.resolve(args.path ?? ".");

  let info: Stats;
  try {
    info = await Bun.file(abs).stat();
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new GlobError(`glob: directory not found: ${rel}`, { cause: err });
    }
    throw err;
  }

  if (!info.isDirectory()) {
    throw new GlobError(`glob: not a directory: ${rel}`);
  }

  try {
    await access(abs, constants.R_OK | constants.X_OK);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "EACCES") {
      throw new GlobError(`glob: permission denied: ${rel}`, { cause: err });
    }
    throw err;
  }

  // The pattern is matched here, not passed as --glob: rg overrides beat .gitignore, so a
  // pattern like '*' would list node_modules. --pre-glob only makes rg validate it.
  const result = await runRipgrep(rgPath, ["--files", "--null", `--pre-glob=${args.pattern}`], abs);

  if (result.kind === "error") {
    throw new GlobError(`glob: ${result.stderr.replace(/^rg: /gm, "").trim()}`);
  }
  if (result.kind === "timeout") {
    throw new GlobError(
      `glob: search timed out after ${RG_TIMEOUT_MS / 1000}s; narrow pattern or path`,
    );
  }

  const matches = compilePattern(args.pattern);
  const listed = result.kind === "ok" ? result.stdout.split("\0") : [];
  const files = await newestFirst(
    abs,
    listed.filter((file) => file !== "" && matches(file)),
  );

  if (files.length === 0) {
    return `[no files match '${args.pattern}' in ${rel}]`;
  }
  return formatPaths(files, rel, args.limit ?? MAX_RESULTS);
}

function compilePattern(pattern: string): (file: string) => boolean {
  if (pattern.endsWith("/")) {
    return () => false;
  }
  const lower = pattern.toLowerCase();
  const glob = new Bun.Glob(lower.includes("/") ? lower.replace(/^\/+/, "") : `**/${lower}`);
  return (file) => glob.match(file.toLowerCase());
}

async function newestFirst(abs: string, files: string[]): Promise<string[]> {
  const stamped = await Promise.all(
    files.map((file) =>
      Bun.file(path.join(abs, file))
        .stat()
        .then(
          (info) => ({ file, mtime: info.mtimeMs }),
          (err: unknown) => {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
            throw err;
          },
        ),
    ),
  );
  return stamped
    .filter((entry) => entry !== undefined)
    .sort((a, b) => b.mtime - a.mtime || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .map((entry) => entry.file);
}

function formatPaths(files: string[], rel: string, limit: number): string {
  const shown = files.slice(0, limit).map((file) => path.join(rel, file));
  if (files.length > limit) {
    shown.push(`[showing ${limit} of ${files.length} files; narrow pattern or path]`);
  }
  return shown.join("\n");
}
