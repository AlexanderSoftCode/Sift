import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

export const RG_DEFAULT_ARGS = [
  "--no-config",
  "--hidden",
  "--no-ignore-global",
  "--no-messages",
] as const;

export type RipgrepResult =
  | { kind: "ok"; stdout: string }
  | { kind: "no_matches" }
  | { kind: "error"; stderr: string }
  | { kind: "timeout" };
export const RG_TIMEOUT_MS = 10_000;

export class RipgrepNotFoundError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RipgrepNotFoundError";
  }
}

export function resolveRipgrep(
  repoRoot = path.join(import.meta.dir, "..", ".."),
  execPath = process.execPath,
): string {
  const isSourceCheckout = existsSync(path.join(repoRoot, "scripts", "fetch-rg.ts"));

  const candidate = isSourceCheckout
    ? path.join(repoRoot, "vendor", `${process.platform}-${process.arch}`, "rg")
    : path.join(path.dirname(execPath), "rg");

  if (existsSync(candidate)) return candidate;

  const hint = isSourceCheckout ? "run `bun run scripts/fetch-rg.ts`" : "reinstall @atwarp/sift";
  throw new RipgrepNotFoundError(`ripgrep (rg) not found; ${hint}`);
}

export async function runRipgrep(
  rgPath: string,
  args: readonly string[],
  cwd: string,
  timeoutMs = RG_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<RipgrepResult> {
  signal?.throwIfAborted();
  const gitArgs = (await isInsideGitRepo(cwd)) ? [] : ["--no-require-git"];
  signal?.throwIfAborted();
  const proc = Bun.spawn([rgPath, ...RG_DEFAULT_ARGS, ...gitArgs, ...args, "--glob=!.git"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
    signal,
    killSignal: "SIGKILL",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    proc.stdout.text(),
    proc.stderr.text(),
    proc.exited,
  ]);
  signal?.throwIfAborted();
  const timedOut = proc.signalCode !== null;
  if (timedOut) {
    return { kind: "timeout" };
  }
  const skippedUnreadable = exitCode === 2 && stderr === "";
  if (exitCode === 1 || (skippedUnreadable && stdout === "")) {
    return { kind: "no_matches" };
  }
  if (exitCode !== 0 && !skippedUnreadable) {
    return { kind: "error", stderr };
  }
  return { kind: "ok", stdout };
}

async function isInsideGitRepo(dir: string): Promise<boolean> {
  let current = path.resolve(dir);
  while (true) {
    const found = await stat(path.join(current, ".git")).then(
      () => true,
      () => false,
    );
    if (found) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}
