import { describe, expect, test } from "bun:test";
import { fitWidth, MainScreen } from "./screen";
import { TestScreen } from "./test_screen";

function recorder(screen: TestScreen) {
  const writes: string[] = [];
  return {
    writes,
    out: {
      get columns() {
        return screen.columns;
      },
      get rows() {
        return screen.rows;
      },
      write(chunk: string) {
        writes.push(chunk);
        screen.write(chunk);
        return true;
      },
    },
  };
}

const rows = (n: number, prefix = "line") => Array.from({ length: n }, (_, i) => `${prefix} ${i}`);

describe("MainScreen", () => {
  test("appending and editing rows in the viewport never clears scrollback and syncs each frame", async () => {
    const term = new TestScreen(30, 6);
    const { out, writes } = recorder(term);
    const screen = new MainScreen(out);
    const lines = rows(4);
    screen.render([...lines, "> "]);
    for (let i = 4; i < 12; i++) {
      lines.push(`line ${i}`);
      screen.render([...lines, "> "]);
    }
    screen.render([...lines, "> typed"]);

    expect(writes.some((w) => w.includes("\x1b[3J"))).toBe(false);
    for (const w of writes) {
      expect(w.startsWith("\x1b[?2026h")).toBe(true);
      expect(w.endsWith("\x1b[?2026l")).toBe(true);
    }
    expect(await term.scrollback()).toEqual(rows(7));
    expect(await term.visible()).toEqual([...rows(12).slice(7), "> typed"]);
  });

  test("a change above the viewport repaints everything once, without duplicates", async () => {
    const term = new TestScreen(30, 6);
    const { out, writes } = recorder(term);
    const screen = new MainScreen(out);
    const lines = rows(12);
    screen.render(lines);
    lines[1] = "edited 1";
    screen.render(lines);
    expect(writes.at(-1)).toContain("\x1b[2J\x1b[3J\x1b[H");
    expect([...(await term.scrollback()), ...(await term.visible())]).toEqual(lines);
  });

  test("shrinking a full screen keeps the last row pinned", async () => {
    const term = new TestScreen(30, 6);
    const { out } = recorder(term);
    const screen = new MainScreen(out);
    screen.render([...rows(10), "a", "b", "footer"]);
    screen.render([...rows(10), "footer"]);
    const visible = await term.visible();
    expect(visible.at(-1)).toBe("footer");
    expect(visible).not.toContain("");
  });

  test("overflowing lines are truncated so the terminal never wraps them", async () => {
    const term = new TestScreen(20, 6);
    const { out } = recorder(term);
    const screen = new MainScreen(out);
    screen.render([`\x1b[1m${"x".repeat(50)}\x1b[0m`, "next"]);
    expect(await term.visible()).toEqual(["x".repeat(20), "next", "", "", "", ""]);
  });

  test("fitWidth closes styles and OSC 8 links it cuts through", () => {
    const link = "\x1b]8;;file:///a\x07\x1b[4mlong label here\x1b[0m\x1b]8;;\x07";
    const cut = fitWidth(link, 6);
    expect(Bun.stringWidth(cut)).toBe(6);
    expect(cut.endsWith("\x1b[0m\x1b]8;;\x07")).toBe(true);
    expect(fitWidth("short", 10)).toBe("short");
  });
});
