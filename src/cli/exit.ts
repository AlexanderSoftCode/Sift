import type { RunEnd } from "../agent/events";

export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  turnLimit: 3,
  outputLimit: 4,
  contextLimit: 5,
  logWrite: 6,
  tokenLimit: 7,
} as const;

export const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const;
export type CancelSignal = keyof typeof SIGNAL_NUMBERS;

export interface SignalSource {
  on(signal: CancelSignal, listener: () => void): unknown;
  off(signal: CancelSignal, listener: () => void): unknown;
}

export function exitCodeFor(end: RunEnd, signal?: CancelSignal): number {
  if (signal) return 128 + SIGNAL_NUMBERS[signal];
  switch (end.kind) {
    case "done":
      return EXIT.ok;
    case "error":
    case "cancelled":
      return EXIT.error;
    case "turn_limit":
      return EXIT.turnLimit;
    case "token_limit":
      return EXIT.tokenLimit;
    case "output_limit":
      return EXIT.outputLimit;
    case "context_limit":
      return EXIT.contextLimit;
  }
}
