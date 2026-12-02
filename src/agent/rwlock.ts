export type LockMode = "shared" | "exclusive";

export type Release = () => void;

interface Waiter {
  readonly mode: LockMode;
  readonly grant: () => void;
}

export class FifoRwLock {
  private shared = 0;
  private exclusive = false;
  private readonly queue: Waiter[] = [];

  acquire(mode: LockMode): Promise<Release> {
    return new Promise((resolve) => {
      this.queue.push({ mode, grant: () => resolve(this.releaser(mode)) });
      this.drain();
    });
  }

  private drain(): void {
    while (this.queue.length > 0) {
      const next = this.queue[0] as Waiter;
      if (this.exclusive) return;
      if (next.mode === "exclusive") {
        if (this.shared > 0) return;
        this.exclusive = true;
      } else {
        this.shared++;
      }
      this.queue.shift();
      next.grant();
    }
  }

  private releaser(mode: LockMode): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (mode === "exclusive") this.exclusive = false;
      else this.shared--;
      this.drain();
    };
  }
}
