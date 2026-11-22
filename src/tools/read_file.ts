import type { Stats } from "node:fs";
import { z } from "zod";
import { ToolError } from "./errors";
import { defineTool, type ToolContext } from "./registry";

// Module-level constants & reusable decoder (zero per-call allocation)
const DEFAULT_LIMIT = 2000;
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB hard ceiling
const BINARY_SNIFF_BYTES = 8000;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

export class ReadFileError extends ToolError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReadFileError";
  }
}

// Validates arguments a model sends back
export const ReadFileArgs = z.object({
  path: z.string().nonempty(),

  offset: z.number().int().gt(0).optional().describe("Line number to start reading (1-based)"),

  limit: z
    .number()
    .int()
    .gt(0)
    .optional()
    .describe("Maximum number of lines to read (e.g., offset 1 and limit 10 returns lines 1-10)"),
});

export type ReadFileArgs = z.infer<typeof ReadFileArgs>;

export const readFileTool = defineTool({
  name: "read_file",
  description:
    "Read file contents and return as numbered lines. " +
    "Large files are capped; use `offset` and `limit` to page through sections when reading large files. " +
    "Use this instead of running 'cat' through bash. Use `grep` to search inside files. " +
    "Paths are relative to the working directory and cannot venture outside it.",
  args: ReadFileArgs,
  execute: executeReadFile,
});

export async function executeReadFile(ctx: ToolContext, args: ReadFileArgs): Promise<string> {
  const { abs, rel } = await ctx.ws.resolve(args.path);
  const file = Bun.file(abs);
  let info: Stats;
  try {
    info = await file.stat();
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new ReadFileError(`read_file: file not found: ${rel}`, {
        cause: err,
      });
    }
    if (code === "EACCES") {
      throw new ReadFileError(`read_file: permission denied: ${rel}`, {
        cause: err,
      });
    }
    throw err;
  }

  if (!info.isFile()) {
    throw new ReadFileError(`read_file: ${rel} is not a file; use bash \`ls\` to list directories`);
  }

  if (info.size > MAX_FILE_BYTES) {
    const mib = (info.size / 1024 / 1024).toFixed(1);
    throw new ReadFileError(
      `read_file: ${rel} is ${mib} MiB, over the ${MAX_FILE_BYTES / 1024 / 1024} MiB limit; ` +
        `use bash (e.g. \`head\`, \`sed -n '100,200p'\`, \`grep -n\`) to inspect parts of it`,
    );
  }

  const bytes = await file.bytes();

  if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    throw new ReadFileError(
      `read_file: ${rel} appears to be a binary file; use bash (e.g. \`file\`, \`xxd | head\`) to inspect it`,
    );
  }
  const text = UTF8_DECODER.decode(bytes);
  if (text === "") {
    ctx.reads.record(abs, info);
    return "[empty file]";
  }

  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);

  const offset = args.offset ?? 1;
  const limit = args.limit ?? DEFAULT_LIMIT;

  if (offset > lines.length) {
    throw new ReadFileError(
      `read_file: offset ${offset} exceeds the ${lines.length} lines in ${rel}; use an offset from 1 to ${lines.length}`,
    );
  }
  ctx.reads.record(abs, info);
  const start = offset - 1;
  const end = Math.min(start + limit, lines.length);
  const body = lines
    .slice(start, end)
    .map((line, i) => `${start + i + 1}\t${line}`)
    .join("\n");

  if (end < lines.length) {
    return `${body}\n[truncated: showing lines ${offset}-${end} of ${lines.length}; use offset=${end + 1} to continue]`;
  }
  return body;
}
