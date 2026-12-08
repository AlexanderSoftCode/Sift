type Stamp = { mtimeMs: number; size: number };
export type ReadStatus = "unread" | "current" | "stale";

export class ReadTracker {
  private readonly stamps = new Map<string, Stamp>();

  record(path: string, stamp: Stamp): void {
    this.stamps.set(path, { mtimeMs: stamp.mtimeMs, size: stamp.size });
  }
  check(path: string, stamp: Stamp): ReadStatus {
    const stored = this.stamps.get(path);
    if (!stored) {
      return "unread";
    } else if (stored.mtimeMs !== stamp.mtimeMs || stored.size !== stamp.size) {
      return "stale";
    }
    return "current";
  }
  clear(): void {
    this.stamps.clear();
  }
}
