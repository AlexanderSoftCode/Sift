import { capture } from "./capture";
import {
  type ExecOptions,
  type ExecResult,
  type Executor,
  MAX_OUTPUT_BYTES,
  OUTPUT_HEAD_BYTES,
  OUTPUT_TAIL_BYTES,
} from "./executor";

export const KILL_GRACE_MS = 2000;
export const DRAIN_TIMEOUT_MS = 2000;
const POLL_MS = 10;
const REAP_LIMIT_MS = 500;

export interface LocalExecutorOptions {
  readonly drainTimeoutMs?: number;
  readonly killGraceMs?: number;
  readonly headBytes?: number;
  readonly tailBytes?: number;
  readonly maxOutputBytes?: number;
}

export class LocalExecutor implements Executor {
  private readonly drainTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly headBytes: number;
  private readonly tailBytes: number;
  private readonly maxOutputBytes: number;

  constructor(options: LocalExecutorOptions = {}) {
    this.drainTimeoutMs = options.drainTimeoutMs ?? DRAIN_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.headBytes = options.headBytes ?? OUTPUT_HEAD_BYTES;
    this.tailBytes = options.tailBytes ?? OUTPUT_TAIL_BYTES;
    this.maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  }

  async run(command: string, opts: ExecOptions): Promise<ExecResult> {
    const { signal } = opts;
    signal?.throwIfAborted();

    // Bun's own timeout, signal and maxBuffer options kill only the shell, not its group
    const proc = Bun.spawn(["bash", "-c", command], {
      cwd: opts.cwd,
      env: commandEnv(opts),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    const pgid = proc.pid;
    let timedOut = false;
    let backgroundKilled = false;
    let outputDetached = false;
    let outputLimitHit = false;
    let terminating: Promise<void> | undefined;
    let forceKill = false;
    const terminate = (graceful: boolean): Promise<void> => {
      // Abort or output overflow can interrupt an in-progress SIGTERM grace period.
      if (!graceful) forceKill = true;
      terminating ??= (async () => {
        if (graceful) {
          if (!(await signalGroup(pgid, "SIGTERM"))) return;
          if (await waitGone(pgid, this.killGraceMs, () => forceKill)) return;
        }
        if (await signalGroup(pgid, "SIGKILL")) {
          await waitGone(pgid, REAP_LIMIT_MS);
        }
      })();
      // Timer and abort callbacks can start termination before we await it.
      terminating.catch(() => undefined);
      return terminating;
    };

    const timer = setTimeout(() => {
      timedOut = true;
      void terminate(true);
    }, opts.timeoutMs);
    const abortWait = Promise.withResolvers<void>();
    const onAbort = () => {
      abortWait.resolve();
      void terminate(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const cap = capture([proc.stdout, proc.stderr], {
        headBytes: this.headBytes,
        tailBytes: this.tailBytes,
        maxBytes: this.maxOutputBytes,
        onLimit: () => {
          outputLimitHit = true;
          void terminate(false);
        },
      });
      await proc.exited;
      clearTimeout(timer);
      if (!terminating && (await signalGroup(pgid, 0))) {
        backgroundKilled = true;
        void terminate(true);
      }
      await terminating;
      const outcome = signal?.aborted
        ? "aborted"
        : await drain(cap.done, this.drainTimeoutMs, abortWait.promise);
      switch (outcome) {
        case "done":
          break;
        case "aborted":
          await cap.cancel();
          break;
        case "timeout":
          outputDetached = true;
          await cap.cancel();
          await cap.done;
          break;
      }
      signal?.throwIfAborted();

      return {
        ...cap.result(),
        exitCode: proc.exitCode,
        signal: proc.signalCode,
        timedOut,
        backgroundKilled,
        outputLimitHit,
        outputDetached,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

function commandEnv(opts: ExecOptions): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, ...opts.env };
  if (process.platform === "win32") {
    const hidden = new Set(opts.unsetEnv.map((name) => name.toUpperCase()));
    for (const name of Object.keys(env)) if (hidden.has(name.toUpperCase())) delete env[name];
  } else {
    for (const name of opts.unsetEnv) delete env[name];
  }
  return env;
}

async function drain(
  done: Promise<void>,
  ms: number,
  aborted: Promise<void>,
): Promise<"done" | "timeout" | "aborted"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  try {
    return await Promise.race([
      done.then(() => "done" as const),
      timeout,
      aborted.then(() => "aborted" as const),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitGone(pgid: number, ms: number, interrupted?: () => boolean): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (await signalGroup(pgid, 0, deadline)) {
    if (interrupted?.() || performance.now() >= deadline) return false;
    await Bun.sleep(POLL_MS);
  }
  return true;
}

async function signalGroup(
  pgid: number,
  signal: NodeJS.Signals | 0,
  deadline = performance.now() + REAP_LIMIT_MS,
): Promise<boolean> {
  for (;;) {
    try {
      process.kill(-pgid, signal);
      return true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ESRCH") return false;
      // macOS can report EPERM while the last group members are being reaped.
      if (code !== "EPERM" || performance.now() >= deadline) throw err;
      await Bun.sleep(POLL_MS);
    }
  }
}
