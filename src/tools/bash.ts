import { z } from "zod";
import {
  type ExecResult,
  type Executor,
  MAX_OUTPUT_BYTES,
  OUTPUT_HEAD_BYTES,
  OUTPUT_TAIL_BYTES,
} from "../exec/executor";
import { CREDENTIAL_ENV_NAMES } from "../provider/credentials";
import { ToolError } from "./errors";
import { defineTool, type ToolContext } from "./registry";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;

// No CI: pnpm switches to --frozen-lockfile under it, which breaks fresh installs
export const COMMAND_ENV: Readonly<Record<string, string>> = {
  PAGER: "cat",
  GIT_PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
  GIT_EDITOR: "true",
  GIT_SEQUENCE_EDITOR: "true",
  EDITOR: "true",
  VISUAL: "true",
  TERM: "dumb",
  NO_COLOR: "1",
};

const KIB = 1024;
const MIB = 1024 * KIB;
const NEWLINE = 0x0a;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

export class BashError extends ToolError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BashError";
  }
}

export const BashArgs = z.object({
  command: z.string().min(1),
  timeout: z
    .number()
    .int()
    .min(1)
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe(`Milliseconds; default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}`),
});

export type BashArgs = z.infer<typeof BashArgs>;

export function createBashTool(exec: Executor, credentialEnvNames: readonly string[] = []) {
  const unsetEnv = [...new Set([...CREDENTIAL_ENV_NAMES, ...credentialEnvNames])];
  return defineTool({
    name: "bash",
    description:
      "Run a bash command in the workspace root, for builds, tests, installs, git and other programs. " +
      "Do not use it to read, search or edit files: use read_file instead of cat/head/tail, " +
      "grep and glob instead of grep/rg/find, and edit_file or write_file instead of sed, awk or redirection. " +
      "Each call starts a fresh shell in the workspace root, so cd and exported variables do not carry over; " +
      "chain steps with && in one command. " +
      "stdin is empty, so interactive prompts fail. " +
      "Background processes are stopped when the command exits. " +
      `stdout and stderr are combined; output over ${(OUTPUT_HEAD_BYTES + OUTPUT_TAIL_BYTES) / KIB} KiB ` +
      `keeps its first ${OUTPUT_HEAD_BYTES / KIB} KiB and last ${OUTPUT_TAIL_BYTES / KIB} KiB. ` +
      "The exit code is always reported.",
    args: BashArgs,
    execute: (ctx, args) => executeBash(exec, ctx, args, unsetEnv),
  });
}

export async function executeBash(
  exec: Executor,
  ctx: ToolContext,
  args: BashArgs,
  unsetEnv: readonly string[] = CREDENTIAL_ENV_NAMES,
): Promise<string> {
  if (args.command.includes("\0")) {
    throw new BashError("bash: command contains a null byte");
  }
  const timeoutMs = args.timeout ?? DEFAULT_TIMEOUT_MS;
  let result: ExecResult;
  try {
    result = await exec.run(args.command, {
      cwd: ctx.ws.root,
      env: COMMAND_ENV,
      unsetEnv,
      timeoutMs,
      signal: ctx.signal,
    });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      if (!(await isDirectory(ctx.ws.root))) {
        throw new BashError("bash: the workspace directory no longer exists", { cause: err });
      }
      throw new BashError("bash: could not start bash: not found on PATH", { cause: err });
    }
    throw err;
  }
  return [renderOutput(result), ...notes(result, timeoutMs), status(result)].join("\n");
}

async function isDirectory(abs: string): Promise<boolean> {
  try {
    return (await Bun.file(abs).stat()).isDirectory();
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw err;
  }
}

function renderOutput(r: ExecResult): string {
  if (r.totalBytes === 0) return "[no output]";
  if (r.totalBytes - r.head.length - r.tail.length <= 0) {
    return dropFinalNewline(decode(r.head) + decode(r.tail));
  }
  const head = cutHead(r.head);
  const tail = cutTail(r.tail);
  const lines = r.totalLines - countNewlines(head) - countNewlines(tail);
  const omitted =
    lines > 0 ? plural(lines, "line") : plural(r.totalBytes - head.length - tail.length, "byte");
  const headText = decode(head);
  const sep = headText.endsWith("\n") ? "" : "\n";
  const marker = `${headText}${sep}[truncated: ${omitted} omitted]`;
  return tail.length === 0 ? marker : `${marker}\n${dropFinalNewline(decode(tail))}`;
}

function cutHead(bytes: Uint8Array): Uint8Array {
  const last = bytes.lastIndexOf(NEWLINE);
  if (last > 0) return bytes.subarray(0, last + 1);
  return bytes.subarray(0, completeCharsEnd(bytes));
}

function cutTail(bytes: Uint8Array): Uint8Array {
  const first = bytes.indexOf(NEWLINE);
  if (first !== -1 && first < bytes.length - 1) return bytes.subarray(first + 1);
  let start = 0;
  while (start < Math.min(3, bytes.length) && isContinuation(bytes[start] as number)) start++;
  return bytes.subarray(start);
}

function completeCharsEnd(bytes: Uint8Array): number {
  for (let i = bytes.length - 1; i >= Math.max(0, bytes.length - 4); i--) {
    const byte = bytes[i] as number;
    if (isContinuation(byte)) continue;
    const size = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return i + size <= bytes.length ? bytes.length : i;
  }
  return bytes.length;
}

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function countNewlines(bytes: Uint8Array): number {
  let n = 0;
  for (let i = bytes.indexOf(NEWLINE); i !== -1; i = bytes.indexOf(NEWLINE, i + 1)) n++;
  return n;
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

function notes(r: ExecResult, timeoutMs: number): string[] {
  const out: string[] = [];
  if (r.outputLimitHit) {
    out.push(
      `[output exceeded ${MAX_OUTPUT_BYTES / MIB} MiB; the command and its child processes were killed]`,
    );
  }
  if (r.outputDetached) {
    out.push("[stopped reading output: a detached process still holds it open]");
  }
  if (r.backgroundKilled) {
    out.push("[background processes were stopped when the command exited]");
  }
  if (r.timedOut) {
    out.push(`[timed out after ${timeoutMs} ms; the command and its child processes were killed]`);
  }
  return out;
}

function status(r: ExecResult): string {
  return r.exitCode !== null
    ? `[exit code ${r.exitCode}]`
    : `[killed by ${r.signal ?? "a signal"}]`;
}

function decode(bytes: Uint8Array): string {
  return UTF8_DECODER.decode(bytes);
}

function dropFinalNewline(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}
