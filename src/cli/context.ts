import { readdir } from "node:fs/promises";
import { WorkspaceError, type Workspace } from "../tools/workspace";

export const CONTEXT_FILE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;
export const CONTEXT_FILE_MAX_BYTES = 32 * 1024;
export const ONE_SHOT_NOTICE =
  "Mode: one-shot. The user can't reply, so don't end with a question or an offer of further help: " +
  "finish the task, or explain what you need to continue.";

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

export interface ContextFile {
  readonly name: string;
  readonly text: string;
  readonly totalBytes: number;
  readonly shownBytes: number;
}

export interface Environment {
  readonly os: string;
  readonly workspace: string;
  readonly date: string;
  readonly mode: "one-shot" | "interactive";
}

export async function loadContextFile(
  ws: Workspace,
  warn: (message: string) => void,
): Promise<ContextFile | undefined> {
  let entries: Set<string>;
  try {
    entries = new Set(await readdir(ws.root));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    warn(`skipping context files: cannot read workspace root (${code ?? String(err)})`);
    return undefined;
  }

  for (const name of CONTEXT_FILE_NAMES) {
    if (!entries.has(name)) continue;
    let abs: string;
    try {
      abs = (await ws.resolve(name)).abs;
    } catch (err) {
      if (!(err instanceof WorkspaceError)) throw err;
      warn(`skipping ${name}: ${err.message}`);
      continue;
    }
    const file = Bun.file(abs);
    let bytes: Uint8Array;
    try {
      if (!(await file.stat()).isFile()) continue;
      bytes = await file.bytes();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") continue;
      warn(`skipping ${name}: cannot read it (${code ?? String(err)})`);
      continue;
    }
    let text: string;
    try {
      text = STRICT_UTF8.decode(bytes);
    } catch {
      warn(`skipping ${name}: not valid UTF-8`);
      continue;
    }
    if (bytes.length <= CONTEXT_FILE_MAX_BYTES) {
      return { name, text, totalBytes: bytes.length, shownBytes: bytes.length };
    }
    const cut = cutPoint(bytes, CONTEXT_FILE_MAX_BYTES);
    warn(`${name} is ${bytes.length} bytes; only the first ${cut} are sent to the model`);
    return {
      name,
      text: STRICT_UTF8.decode(bytes.subarray(0, cut)),
      totalBytes: bytes.length,
      shownBytes: cut,
    };
  }
  return undefined;
}

export function buildContextMessage(
  file: ContextFile | undefined,
  env: Environment,
  prompt: string,
): string {
  const parts: string[] = [];
  if (file) {
    const body = file.text.endsWith("\n") || file.text === "" ? file.text : `${file.text}\n`;
    const notice =
      file.shownBytes < file.totalBytes
        ? `[truncated: first ${file.shownBytes} of ${file.totalBytes} bytes shown; read ${file.name} for the rest]\n`
        : "";
    parts.push(
      `<project_instructions path="${file.name}">\n` +
        `The repository's ${file.name}. Follow it where it applies; the user's request takes precedence if they conflict.\n\n` +
        `${body}${notice}</project_instructions>`,
    );
  }
  const modeLine = env.mode === "one-shot" ? `${ONE_SHOT_NOTICE}\n` : "";
  parts.push(
    `<environment>\nOS: ${env.os}\nWorkspace: ${env.workspace}\nDate: ${env.date}\n${modeLine}</environment>`,
  );
  parts.push(prompt);
  return parts.join("\n\n");
}

export function localDate(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function cutPoint(bytes: Uint8Array, max: number): number {
  const newline = bytes.lastIndexOf(0x0a, max - 1);
  if (newline >= 0) return newline + 1;
  let cut = max;
  while (cut > 0 && ((bytes[cut] ?? 0) & 0xc0) === 0x80) cut--;
  return cut;
}
