import type { OutputStream } from "./output";

export class MemoryStream implements OutputStream {
  text = "";
  readonly errorListeners: ((err: Error) => void)[] = [];
  constructor(private readonly fail?: () => Error) {}

  write(chunk: string, callback?: (err?: Error | null) => void): boolean {
    const err = this.fail?.();
    if (err) {
      queueMicrotask(() => {
        callback?.(err);
        for (const listener of this.errorListeners) listener(err);
      });
      return false;
    }
    this.text += chunk;
    queueMicrotask(() => callback?.());
    return true;
  }

  on(_event: "error", listener: (err: Error) => void): unknown {
    this.errorListeners.push(listener);
    return this;
  }
}
