import { describe, expect, test } from "bun:test";
import { ReadTracker } from "./read_tracker";

describe("ReadTracker", () => {
  const stamp = { mtimeMs: 1000.5, size: 42 };

  test("a path never recorded is unread", () => {
    expect(new ReadTracker().check("/w/a.txt", stamp)).toBe("unread");
  });

  test("the same mtime and size is current", () => {
    const reads = new ReadTracker();
    reads.record("/w/a.txt", stamp);
    expect(reads.check("/w/a.txt", { mtimeMs: 1000.5, size: 42 })).toBe("current");
  });

  test("a different mtime with the same size is stale", () => {
    const reads = new ReadTracker();
    reads.record("/w/a.txt", stamp);
    expect(reads.check("/w/a.txt", { mtimeMs: 1000.6, size: 42 })).toBe("stale");
  });

  test("a different size with the same mtime is stale", () => {
    const reads = new ReadTracker();
    reads.record("/w/a.txt", stamp);
    expect(reads.check("/w/a.txt", { mtimeMs: 1000.5, size: 43 })).toBe("stale");
  });

  test("recording again replaces the stamp", () => {
    const reads = new ReadTracker();
    reads.record("/w/a.txt", stamp);
    reads.record("/w/a.txt", { mtimeMs: 2000, size: 1 });
    expect(reads.check("/w/a.txt", { mtimeMs: 2000, size: 1 })).toBe("current");
    expect(reads.check("/w/a.txt", stamp)).toBe("stale");
  });

  test("stores a copy, so mutating the caller's object changes nothing", () => {
    const reads = new ReadTracker();
    const stats = { mtimeMs: 5, size: 5 };
    reads.record("/w/a.txt", stats);
    stats.mtimeMs = 6;
    expect(reads.check("/w/a.txt", { mtimeMs: 5, size: 5 })).toBe("current");
  });

  test("paths are tracked independently", () => {
    const reads = new ReadTracker();
    reads.record("/w/a.txt", stamp);
    expect(reads.check("/w/b.txt", stamp)).toBe("unread");
    expect(reads.check("/w/a.txt", stamp)).toBe("current");
  });
});
