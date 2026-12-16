import { dlopen, FFIType } from "bun:ffi";
import { closeSync, constants, openSync } from "node:fs";
import { AuthError } from "./errors";

export const LOCK_TIMEOUT_MS = 45_000;
export const LOCK_POLL_MS = 100;

const LOCK_EX = 2;
const LOCK_NB = 4;

let cached: ((fd: number, op: number) => number) | undefined;

function loadFlock(): (fd: number, op: number) => number {
  if (cached) return cached;

  let lib: string;

  switch (process.platform) {
    case "darwin":
      lib = "libSystem.B.dylib";
      break;
    case "linux":
      lib = "libc.so.6";
      break;
    default:
      throw new Error(`unsupported platform: ${process.platform}`);
  }

  cached = dlopen(lib, {
    flock: {
      args: [FFIType.i32, FFIType.i32],
      returns: FFIType.i32,
    },
  }).symbols.flock;

  return cached;
}

function flock(fd: number, op: number): number {
  return loadFlock()(fd, op);
}

export interface LockOptions {
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly signal?: AbortSignal;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  opts: LockOptions = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? LOCK_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? LOCK_POLL_MS;

  const fd = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);

  try {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (opts.signal?.aborted) throw opts.signal.reason;
      if (flock(fd, LOCK_EX | LOCK_NB) === 0) break;

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new AuthError(
          `timed out after ${timeoutMs / 1000} s waiting for another sift process to finish updating the ChatGPT sign-in`,
        );
      }
      await sleep(Math.min(pollMs, remaining), opts.signal);
    }
    return await fn();
  } finally {
    closeSync(fd);
  }
}
