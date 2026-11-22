import type { Stats } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ToolError } from "./errors";
import { defineTool, type ToolContext } from "./registry";

const BOM = "\uFEFF";
const ENCODER = new TextEncoder();
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

export class WriteFileError extends ToolError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WriteFileError";
  }
}

export const WriteFileArgs = z.object({
  path: z.string().min(1),
  content: z.string().describe("Whole file content, not a diff"),
});

export type WriteFileArgs = z.infer<typeof WriteFileArgs>;

export const writeFileTool = defineTool({
  name: "write_file",
  description:
    "Create a file, or replace the whole content of an existing one. " +
    "Overwriting needs a read_file of that file earlier in the session and fails if the file changed since. " +
    "Missing parent directories are created. " +
    "Use this instead of shell redirection (`>`, `cat <<EOF`) through bash. " +
    "Paths are relative to the working directory and cannot venture outside it.",
  args: WriteFileArgs,
  execute: executeWriteFile,
});

export async function executeWriteFile(ctx: ToolContext, args: WriteFileArgs): Promise<string> {
  const { abs, rel } = await ctx.ws.resolve(args.path);
  const file = Bun.file(abs);

  let info: Stats | undefined;
  try {
    info = await file.stat();
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  let bytes: Uint8Array;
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

    const old = await file.bytes();
    let oldText: string;
    try {
      oldText = STRICT_UTF8.decode(old);
    } catch (err: unknown) {
      throw new WriteFileError(`write_file: ${rel} is not valid UTF-8; use bash to change it`, {
        cause: err,
      });
    }

    bytes = ENCODER.encode(matchExisting(args.content, old, oldText));
    if (Bun.deepEquals(bytes, old)) {
      return `[no changes: ${rel} already has this content]`;
    }
  } else {
    bytes = ENCODER.encode(args.content);
  }

  let created: string | undefined;
  try {
    if (!info) {
      created = await mkdir(path.dirname(abs), { recursive: true });
    }
    await Bun.write(abs, bytes);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM") {
      throw new WriteFileError(`write_file: permission denied: ${rel}`, { cause: err });
    }
    if (code === "EROFS") {
      throw new WriteFileError(`write_file: ${rel} is on a read-only file system`, { cause: err });
    }
    throw err;
  }
  ctx.reads.record(abs, await file.stat());

  const note = created ? `\n[created directory ${path.dirname(rel)}]` : "";
  return `${info ? "overwrote" : "created"} ${rel} (${countLines(args.content)} lines)${note}`;
}

function matchExisting(content: string, old: Uint8Array, oldText: string): string {
  let text = content;
  if (isAllCrlf(oldText)) {
    text = text.replace(/\r?\n/g, "\r\n");
  }
  if (old[0] === 0xef && old[1] === 0xbb && old[2] === 0xbf) {
    text = BOM + (text.startsWith(BOM) ? text.slice(1) : text);
  }
  return text;
}

function isAllCrlf(text: string): boolean {
  return text.includes("\r\n") && !/(?<!\r)\n/.test(text);
}

function countLines(text: string): number {
  return text === "" ? 0 : text.replace(/\r?\n$/, "").split(/\r?\n/).length;
}
