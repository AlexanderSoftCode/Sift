export const OUTPUT_HEAD_BYTES = 8 * 1024;
export const OUTPUT_TAIL_BYTES = 24 * 1024;
export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface ExecOptions {
  readonly cwd: string;
  /** Overrides merged over the inherited environment, not a replacement */
  readonly env: Readonly<Record<string, string>>;
  /** Removed after env is merged, so they win over env */
  readonly unsetEnv: readonly string[];
  readonly timeoutMs: number;
  /** On abort, run rejects with signal.reason instead of returning a result */
  readonly signal?: AbortSignal;
}

export interface ExecResult {
  /** Holds all of the output when nothing was omitted */
  readonly head: Uint8Array;
  /** Empty when nothing was omitted; omitted = totalBytes - head.length - tail.length */
  readonly tail: Uint8Array;
  readonly totalBytes: number;
  /** Newline bytes in the whole output, omitted part included */
  readonly totalLines: number;
  readonly exitCode: number | null;
  /** Set instead of exitCode when the process was killed */
  readonly signal: NodeJS.Signals | number | null;
  readonly timedOut: boolean;
  /** Processes still in the group after the shell exited were killed */
  readonly backgroundKilled: boolean;
  readonly outputLimitHit: boolean;
  /** A process outside the group kept the pipes open, so reading stopped and output may be incomplete */
  readonly outputDetached: boolean;
}

export interface Executor {
  run(command: string, opts: ExecOptions): Promise<ExecResult>;
}
