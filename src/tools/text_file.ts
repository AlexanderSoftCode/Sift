import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import type { ToolError } from "./errors";
import type { FileChange, ToolContext } from "./registry";

export const BOM = "\uFEFF";
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });
const EXACT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type ToolErrorClass = new (message: string, options?: ErrorOptions) => ToolError;

export function hasBom(bytes: Uint8Array): boolean {
  return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

export async function statIfExists(file: Bun.BunFile): Promise<Stats | undefined> {
  try {
    return await file.stat();
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw err;
  }
}

export function decodeUtf8(
  bytes: Uint8Array,
  rel: string,
  tool: string,
  Err: ToolErrorClass,
): string {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch (err: unknown) {
    throw new Err(`${tool}: ${rel} is not valid UTF-8; use bash to change it`, { cause: err });
  }
}

// Decodes the written bytes because encoding replaces lone surrogates in the tool's own string.
export function describeBytes(
  before: Uint8Array | undefined,
  after: Uint8Array,
): Pick<FileChange, "before" | "after" | "beforeHash" | "afterHash"> {
  return {
    before: before ? EXACT_UTF8.decode(before) : "",
    after: EXACT_UTF8.decode(after),
    ...(before ? { beforeHash: sha256(before) } : {}),
    afterHash: sha256(after),
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function readBytes(
  file: Bun.BunFile,
  rel: string,
  tool: string,
  Err: ToolErrorClass,
): Promise<Uint8Array> {
  try {
    return await file.bytes();
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM") {
      throw new Err(`${tool}: permission denied: ${rel}`, { cause: err });
    }
    throw err;
  }
}

export function mapWriteError(err: unknown, rel: string, tool: string, Err: ToolErrorClass): never {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "EACCES" || code === "EPERM") {
    throw new Err(`${tool}: permission denied: ${rel}`, { cause: err });
  }
  if (code === "EROFS") {
    throw new Err(`${tool}: ${rel} is on a read-only file system`, { cause: err });
  }
  throw err;
}

export async function writeText(
  ctx: ToolContext,
  abs: string,
  rel: string,
  bytes: Uint8Array,
  tool: string,
  Err: ToolErrorClass,
): Promise<void> {
  const file = Bun.file(abs);
  try {
    await Bun.write(file, bytes);
  } catch (err: unknown) {
    mapWriteError(err, rel, tool, Err);
  }
  ctx.reads.record(abs, await file.stat());
}
