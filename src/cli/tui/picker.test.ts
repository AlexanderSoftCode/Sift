import { expect, test } from "bun:test";
import { parseKeys, createPasteState } from "./editor";
import { reducePicker, renderPicker } from "./picker";
const rows = Array.from({ length: 12 }, (_, i) => ({
  id: String(i),
  label: `row ${i}\x1b[2J\n${"字".repeat(50)}`,
  group: "API",
}));
const picker = { rows, title: "Models", notes: [], filter: true, save: true };
test("wrap, scroll and save the highlighted item", () => {
  const cursor = { query: "" };
  const last = reducePicker(cursor, picker, { kind: "up" });
  if (last === "cancel" || !("query" in last)) throw Error();
  const lines = renderPicker(last, picker, 60);
  expect(lines.filter((l) => l.includes("row "))).toHaveLength(8);
  expect(lines.join("")).toContain("→   row 11");
  expect(lines.join("")).not.toContain("\x1b[2J");
  expect(lines.join("")).not.toContain("\n");
  expect(lines.every((l) => Bun.stringWidth(l) <= 60)).toBe(true);
  expect(
    reducePicker(last, picker, parseKeys("\x13", createPasteState()).at(0) ?? { kind: "enter" }),
  ).toMatchObject({
    choice: rows[11],
    save: true,
  });
  expect(reducePicker(last, picker, { kind: "down" })).toEqual({ ...cursor, focus: "0" });
});

test("backspace on an empty query keeps focus and ungrouped rows separate from groups", () => {
  const focused = { query: "", focus: "5" };
  expect(reducePicker(focused, picker, { kind: "backspace" })).toBe(focused);
  const mixed = {
    title: "Models",
    notes: [],
    filter: true,
    save: false,
    rows: [
      { id: "a", label: "model-a", group: "openai · API key" },
      { id: "custom", label: 'Use "x" with test' },
    ],
  };
  const rendered = renderPicker({ query: "x", focus: "a" }, mixed, 60);
  const customIdx = rendered.findIndex((l) => l.includes('Use "x" with test'));
  expect(customIdx).toBeGreaterThan(0);
  expect(rendered[customIdx - 1]?.trim()).toBe("");
});
