import { describe, expect, test } from "bun:test";
import { FifoRwLock, type LockMode } from "./rwlock";

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function track(lock: FifoRwLock, log: string[], name: string, mode: LockMode) {
  const state = { release: undefined as (() => void) | undefined };
  const granted = lock.acquire(mode).then((release) => {
    log.push(name);
    state.release = release;
  });
  return { state, granted };
}

describe("FifoRwLock", () => {
  test("shared holders run together", async () => {
    const lock = new FifoRwLock();
    const log: string[] = [];
    track(lock, log, "a", "shared");
    track(lock, log, "b", "shared");
    track(lock, log, "c", "shared");
    await settle();
    expect(log).toEqual(["a", "b", "c"]);
  });

  test("an exclusive request waits for every earlier shared holder", async () => {
    const lock = new FifoRwLock();
    const log: string[] = [];
    const a = track(lock, log, "a", "shared");
    const b = track(lock, log, "b", "shared");
    track(lock, log, "x", "exclusive");
    await settle();
    expect(log).toEqual(["a", "b"]);
    a.state.release?.();
    await settle();
    expect(log).toEqual(["a", "b"]);
    b.state.release?.();
    await settle();
    expect(log).toEqual(["a", "b", "x"]);
  });

  test("a shared request behind a waiting exclusive one does not jump the queue", async () => {
    const lock = new FifoRwLock();
    const log: string[] = [];
    const a = track(lock, log, "a", "shared");
    const x = track(lock, log, "x", "exclusive");
    track(lock, log, "b", "shared");
    await settle();
    expect(log).toEqual(["a"]);
    a.state.release?.();
    await settle();
    expect(log).toEqual(["a", "x"]);
    x.state.release?.();
    await settle();
    expect(log).toEqual(["a", "x", "b"]);
  });

  test("exclusive holders run one at a time in request order", async () => {
    const lock = new FifoRwLock();
    const log: string[] = [];
    const x = track(lock, log, "x", "exclusive");
    const y = track(lock, log, "y", "exclusive");
    track(lock, log, "z", "exclusive");
    await settle();
    expect(log).toEqual(["x"]);
    x.state.release?.();
    await settle();
    expect(log).toEqual(["x", "y"]);
    y.state.release?.();
    await settle();
    expect(log).toEqual(["x", "y", "z"]);
  });

  test("shared requests after an exclusive holder are granted together when it releases", async () => {
    const lock = new FifoRwLock();
    const log: string[] = [];
    const x = track(lock, log, "x", "exclusive");
    track(lock, log, "a", "shared");
    track(lock, log, "b", "shared");
    track(lock, log, "y", "exclusive");
    await settle();
    x.state.release?.();
    await settle();
    expect(log).toEqual(["x", "a", "b"]);
  });

  test("releasing twice has no extra effect", async () => {
    const lock = new FifoRwLock();
    const log: string[] = [];
    const a = track(lock, log, "a", "shared");
    track(lock, log, "b", "shared");
    track(lock, log, "x", "exclusive");
    await settle();
    a.state.release?.();
    a.state.release?.();
    await settle();
    expect(log).toEqual(["a", "b"]);
  });

  test("an uncontended exclusive request is granted at once", async () => {
    const lock = new FifoRwLock();
    const log: string[] = [];
    track(lock, log, "x", "exclusive");
    await settle();
    expect(log).toEqual(["x"]);
  });
});
