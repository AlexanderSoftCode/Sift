import { mkdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ToolError } from "./errors";
import { defineTool, type ToolContext } from "./registry";
import {
  BOM,
  decodeUtf8,
  describeBytes,
  hasBom,
  mapWriteError,
  readBytes,
  statIfExists,
  writeText,
} from "./text_file";

const ENCODER = new TextEncoder();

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
    "Prefer edit_file for targeted changes to existing files. " +
    "Overwriting needs a read_file of that file earlier in the session and fails if the file changed since. " +
    "Missing parent directories are created. " +
    "Use this instead of shell redirection (`>`, `cat <<EOF`) through bash.",
  args: WriteFileArgs,
  execute: executeWriteFile,
});

export async function executeWriteFile(ctx: ToolContext, args: WriteFileArgs): Promise<string> {
  const { abs, rel } = await ctx.ws.resolve(args.path);
  const file = Bun.file(abs);
  const info = await statIfExists(file);

  let bytes: Uint8Array;
  let old: Uint8Array | undefined;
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

    old = await readBytes(file, rel, "write_file", WriteFileError);
    const oldText = decodeUtf8(old, rel, "write_file", WriteFileError);
    bytes = ENCODER.encode(matchExisting(args.content, old, oldText));
    if (Bun.deepEquals(bytes, old)) {
      return `[no changes: ${rel} already has this content]`;
    }
  } else {
    bytes = ENCODER.encode(args.content);
  }

  let created: string | undefined;
  if (!info) {
    try {
      created = await mkdir(path.dirname(abs), { recursive: true });
    } catch (err: unknown) {
      mapWriteError(err, rel, "write_file", WriteFileError);
    }
  }
  await writeText(ctx, abs, rel, bytes, "write_file", WriteFileError);
  ctx.onFileChange?.({
    path: rel,
    absPath: abs,
    kind: info ? "overwrite" : "create",
    ...describeBytes(old, bytes),
    startLine: 1,
  });

  const note = created ? `\n[created directory ${path.dirname(rel)}]` : "";
  return `${info ? "overwrote" : "created"} ${rel} (${countLines(args.content)} lines)${note}`;
}

function matchExisting(content: string, old: Uint8Array, oldText: string): string {
  let text = content;
  if (isAllCrlf(oldText)) {
    text = text.replace(/\r?\n/g, "\r\n");
  }
  if (hasBom(old)) {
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
