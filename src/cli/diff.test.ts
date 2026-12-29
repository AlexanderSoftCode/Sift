import { describe, expect, test } from "bun:test";
import { computeDiff } from "./diff";

describe("computeDiff", () => {
  test("identical text produces no hunks and zero counts", () => {
    expect(computeDiff("a\nb\n", "a\nb\n")).toEqual({ hunks: [], added: 0, removed: 0 });
    expect(computeDiff("", "")).toEqual({ hunks: [], added: 0, removed: 0 });
  });

  test("newly created file marks all lines as added", () => {
    const diff = computeDiff("", "one\ntwo\n");
    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(0);
    expect(diff.hunks).toHaveLength(1);
    expect(diff.hunks[0]?.lines).toEqual([
      { kind: "add", newLine: 1, text: "one" },
      { kind: "add", newLine: 2, text: "two" },
    ]);
  });

  test("single-line edit includes surrounding context lines", () => {
    const before = "1\n2\n3\n4\n5\n6\n7\n";
    const after = "1\n2\n3\nFOUR\n5\n6\n7\n";
    const diff = computeDiff(before, after, 1);
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
    expect(diff.hunks).toHaveLength(1);
    expect(diff.hunks[0]?.lines).toEqual([
      { kind: "context", oldLine: 3, newLine: 3, text: "3" },
      { kind: "remove", oldLine: 4, text: "4" },
      { kind: "add", newLine: 4, text: "FOUR" },
      { kind: "context", oldLine: 5, newLine: 5, text: "5" },
    ]);
  });

  test("distant edits produce separate hunks while nearby edits merge", () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
    const afterSeparate = before.replace("line 2", "TWO").replace("line 18", "EIGHTEEN");
    expect(computeDiff(before, afterSeparate, 2).hunks).toHaveLength(2);

    const afterMerged = before.replace("line 2", "TWO").replace("line 5", "FIVE");
    expect(computeDiff(before, afterMerged, 2).hunks).toHaveLength(1);
  });

  test("normalizes CRLF line endings", () => {
    const diff = computeDiff("a\r\nb\r\n", "a\nb\n");
    expect(diff.hunks).toEqual([]);
  });

  test("ignores a leading BOM", () => {
    const diff = computeDiff("\uFEFFa\nb\n", "\uFEFFx\nb\n");
    expect(diff.hunks[0]?.lines.map((l) => l.text)).toEqual(["a", "x", "b"]);
    expect(computeDiff("\uFEFFa\n", "a\n").hunks).toEqual([]);
  });

  test("large divergent inputs fall back cleanly without stalling", () => {
    const before = Array.from({ length: 600 }, (_, i) => `old-${i}`).join("\n");
    const after = Array.from({ length: 600 }, (_, i) => `new-${i}`).join("\n");
    const diff = computeDiff(before, after, 1);
    expect(diff.removed).toBe(600);
    expect(diff.added).toBe(600);
    expect(diff.hunks).toHaveLength(1);
  });
});
