import type { Stats } from "node:fs";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { z } from "zod";
import { ToolError } from "./errors";
import { defineTool, type ToolContext } from "./registry";

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

export class WriteFileError extends ToolError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WriteFileError";
  }
}

export const WriteFileArgs = z.object({
  path: z.string().nonempty(),

  content: z.string(),
});

export type WriteFileArgs = z.infer<typeof WriteFileArgs>;

export const writeFileTool = defineTool({
  name: "write_file",
  description: "Write file contents and stuff",
  args: WriteFileArgs,
  execute: executeWriteFile,
});

export async function executeWriteFile(ctx: ToolContext, args: WriteFileArgs): Promise<string> {
  const { abs, rel } = await ctx.ws.resolve(args.path);
  const file = Bun.file(abs);
  let info: Stats | undefined;
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  let text: string | undefined;
  try {
    info = await file.stat();
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  if (info) {
    if (!info.isFile()) {
      throw new WriteFileError(`write_file: ${rel} is not a file`);
    }

    const state = ctx.reads.check(abs, info);
    if (state === "unread") {
      throw new WriteFileError(
        `write_file: ${rel} exists but has not been read; read it with read_file before overwriting it`,
      );
    }
    if (state === "stale") {
      throw new WriteFileError(
        `write_file: ${rel} changed since it was last read; read it again before overwriting it`,
      );
    }
    try {
      bytes = await file.bytes();
      text = STRICT_UTF8.decode(bytes);
    } catch (err) {
      if (err instanceof TypeError) {
        throw new WriteFileError(`write_file: ${rel} is not valid UTF-8; use bash to change it`, {
          cause: err,
        });
      }
      throw err;
    }
  }
  let output = args.content;
  if (text !== undefined && isAllCrlf(text)) {
    output = output.replace(/\r?\n/g, "\r\n");
  }
  if (bytes !== undefined && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    output = output.startsWith("\uFEFF") ? output.slice(1) : output;
    output = `\uFEFF${output}`;
  }
  const encoded = new TextEncoder().encode(output);
  if (bytes !== undefined && Bun.deepEquals(bytes, encoded)) {
    return `[no changes: ${rel} already has this content]`;
  }
  let created: string | undefined;
  try {
    created = await mkdir(path.dirname(abs), { recursive: true });
    await Bun.write(abs, output);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
      throw new WriteFileError(`write_file: permission denied: ${rel}`, { cause: err });
    } else {
      throw err;
    }
  }
  const written = await file.stat();
  ctx.reads.record(abs, written);
  const note = created ? `\n[created directory ${path.dirname(rel)}]` : "";
  return `${info ? "overwrote" : "created"} ${rel} (${countLines(args.content)} lines)${note}`;
}

function countLines(text: string): number {
  if (text === "") return 0;
  return text.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

function isAllCrlf(text: string): boolean {
  // a bare LF is a \n with no \r before it
  return text.includes("\r\n") && !/(?<!\r)\n/.test(text);
}
