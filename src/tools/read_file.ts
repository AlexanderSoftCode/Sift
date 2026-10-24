import { stat } from "node:fs/promises";
import { z } from "zod";
import { ToolError } from "./errors";
import type { ToolDefinition } from "../provider/types";
import type { Workspace } from "./workspace";

// 1. Module-level constants & reusable decoder (zero per-call allocation)
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB hard ceiling
const BINARY_SNIFF_BYTES = 8000;

// fatal: false replaces stray non-UTF8 bytes, or set fatal: true to strictly reject non-UTF8
const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

export class ReadFileError extends ToolError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReadFileError";
  }
}
// Validates arguments a model sends back
export const ReadFileArgs = z.object({
  path: z.string(),

  offset: z
    .number()
    .int()
    .gt(0)
    .optional()
    .describe("Line number to start reading (1-based)"),

  limit: z
    .number()
    .int()
    .gt(0)
    .optional()
    .describe("Maximum number of lines to read (e.g., offset 1 and limit 10 returns lines 1-10)"),
});

export const readFileTool: ToolDefinition = {
  type: "function",
  function: {
    name: "read_file",
    description:
      "Read file contents and return as numbered lines. " +
      "Large files are capped; use `offset` and `limit` to page through sections when reading large files. " +
      "Use this instead of running 'grep' or 'cat' through bash. " +
      "Paths are relative to the working directory and cannot venture outside it.",
    parameters: z.toJSONSchema(ReadFileArgs),
  },
};

export async function executeReadFile(ws: Workspace, rawArgs: unknown): Promise<string> {
  const parsed = ReadFileArgs.safeParse(rawArgs);
  if (!parsed.success) {
    throw new ReadFileError(`read_file: invalid arguments\n${z.prettifyError(parsed.error)}`);
  }

  const { abs, rel } = await ws.resolve(parsed.data.path);
  let info;
  try {
    info = await stat(abs);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new ReadFileError(`File not found: ${rel}`, { cause: err });
    }
    if (code === "EACCES") {
      throw new ReadFileError(`Permission denied: ${rel}`, { cause: err });
    }
    throw new ReadFileError(`read_file: cannot access ${rel}: ${(err as Error)?.message}`);
  }

  if (!info.isFile()) {
    throw new ReadFileError(`read_file is not a file: ${rel}`)
  }

  if (info.size > MAX_FILE_BYTES) {
    const mib = (info.size / 1024 / 1024).toFixed(1);
    throw new ReadFileError(
      `read_file: ${rel} is ${mib} MiB, over the ${MAX_FILE_BYTES / 1024 / 1024} MiB limit; ` +
        `use bash (e.g. \`head\`, \`sed -n '100,200p'\`, \`grep -n\`) to inspect parts of it`,
    );
  }
}
