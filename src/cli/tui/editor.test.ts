import { describe, expect, test } from "bun:test";
import { callUsage } from "../../provider/types";
import {
  createEditorState,
  createPasteState,
  type FooterMeta,
  getSlashMatches,
  parseKeys,
  reduceEditor,
  renderFooter,
  renderPromptArea,
  SLASH_COMMANDS,
} from "./editor";

const META: FooterMeta = {
  workspaceLabel: "~/projects/Sift",
  workspaceAbs: "/home/user/projects/Sift",
  branch: "main",
  model: "deepseek-reasoner",
  showThinking: true,
  usage: callUsage({ inputTokens: 1200, outputTokens: 350, cacheReadTokens: 900 }),
};

function feed(raw: string, initial = createEditorState()) {
  const paste = createPasteState();
  let state = initial;
  let lastAction = { type: "none" } as ReturnType<typeof reduceEditor>["action"];
  for (const key of parseKeys(raw, paste)) {
    const next = reduceEditor(state, key);
    state = next.state;
    if (next.action.type !== "none") lastAction = next.action;
  }
  return { state, action: lastAction };
}

describe("parseKeys", () => {
  test("parses arrows, enter, tab, backspace, and ctrl keys", () => {
    const paste = createPasteState();
    const keys = parseKeys("hi\x1b[A\x1b[B\x7f\t\r\x03", paste);
    expect(keys).toEqual([
      { kind: "text", text: "hi" },
      { kind: "up" },
      { kind: "down" },
      { kind: "backspace" },
      { kind: "tab" },
      { kind: "enter" },
      { kind: "ctrl_c" },
    ]);
  });

  test("a CSI sequence without a final byte falls through to a bare Escape and text", () => {
    expect(parseKeys("\x1b[", createPasteState())).toEqual([
      { kind: "escape" },
      { kind: "text", text: "[" },
    ]);
    expect(parseKeys("\x1b[1;5", createPasteState())).toEqual([
      { kind: "escape" },
      { kind: "text", text: "[1;5" },
    ]);
  });

  test("reassembles bracketed paste across chunks", () => {
    const paste = createPasteState();
    expect(parseKeys("\x1b[200~hello ", paste)).toEqual([]);
    expect(parseKeys("world\nline2\x1b[201~!", paste)).toEqual([
      { kind: "paste", text: "hello world\nline2" },
      { kind: "text", text: "!" },
    ]);
  });
});

describe("reduceEditor & slash menu", () => {
  test("grapheme-safe backspace removes a full emoji cluster", () => {
    const { state } = feed("hi 👋\x7f");
    expect(state.text).toBe("hi ");
    expect(state.cursor).toBe(3);
  });

  test("typing / opens the scrollable slash menu with 5 visible rows and counter", () => {
    const { state } = feed("/");
    expect(getSlashMatches(state).length).toBe(SLASH_COMMANDS.length);

    const rendered = renderPromptArea(state, META, 80);
    const plain = rendered.lines.map((l) => Bun.stripANSI(l)).join("\n");
    expect(plain).toContain("→ /help");
    expect(plain).toContain(`(1/${SLASH_COMMANDS.length})`);
    expect(plain).toContain("~/projects/Sift (main)");
    expect(plain).toContain("deepseek-reasoner · thinking");
    expect(plain).toContain("75% cached");
  });

  test("arrow keys scroll the slash menu and Enter submits the selected command", () => {
    // Move down twice from index 0 -> index 2 (/model)
    const { action } = feed("/\x1b[B\x1b[B\r");
    expect(action).toEqual({ type: "submit", text: "/model" });
  });

  test("Tab autocompletes the selected command with a trailing space when it takes an argument", () => {
    const { state } = feed("/mo\t");
    expect(state.text).toBe("/model ");
    expect(getSlashMatches(state)).toEqual([]);
  });

  test("Escape dismisses the slash menu without erasing text", () => {
    const { state } = feed("/he\x1b");
    expect(state.text).toBe("/he");
    expect(getSlashMatches(state)).toEqual([]);
  });

  test("history navigation recalls previous submissions and restores draft", () => {
    let { state } = feed("first prompt\r");
    ({ state } = feed("second prompt\r", state));
    ({ state } = feed("draft", state));
    ({ state } = feed("\x1b[A", state));
    expect(state.text).toBe("second prompt");
    ({ state } = feed("\x1b[A", state));
    expect(state.text).toBe("first prompt");
    ({ state } = feed("\x1b[B\x1b[B", state));
    expect(state.text).toBe("draft");
  });

  test("Ctrl+C clears non-empty input, then requires a second Ctrl+C to exit", () => {
    let res = feed("abc\x03");
    expect(res.action.type).toBe("none");
    expect(res.state.text).toBe("");

    res = feed("\x03", res.state);
    expect(res.action.type).toBe("none");
    expect(res.state.pendingExit).toBe(true);

    res = feed("\x03", res.state);
    expect(res.action).toEqual({ type: "exit" });
  });

  test("Ctrl+D exits immediately on empty input", () => {
    expect(feed("\x04").action).toEqual({ type: "exit" });
  });
});

describe("renderPromptArea & renderFooter", () => {
  test("applies symmetric 2-col left and right padding across widths", () => {
    for (const cols of [80, 140]) {
      const rendered = renderPromptArea(createEditorState(), META, cols);
      const plain = rendered.lines.map((l) => Bun.stripANSI(l));
      for (const line of plain) {
        expect(line).toStartWith("  ");
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(cols - 2);
      }
      expect(plain[0]).toBe(`  ${"─".repeat(cols - 4)}`);
      expect(plain[2]).toBe(`  ${"─".repeat(cols - 4)}`);

      const footer = renderFooter(META, cols).map((l) => Bun.stripANSI(l));
      expect(footer[0]).toStartWith("  ");
      expect(footer[1]).toStartWith("  ");
      expect(Bun.stringWidth(footer[1] ?? "")).toBe(cols - 2);
    }
  });

  test("renders an inline inverse-video cursor for empty, mid-line, and end-of-line input", () => {
    const empty = renderPromptArea(createEditorState(), META, 80);
    expect(empty.lines[1]).toContain("\x1b[7mA\x1b[27m");
    expect(Bun.stripANSI(empty.lines[1] ?? "")).toContain("Ask anything");

    const atEnd = renderPromptArea(feed("abc").state, META, 80);
    expect(atEnd.lines[1]).toContain("abc\x1b[7m \x1b[27m");

    const mid = renderPromptArea(feed("abc\x1b[D").state, META, 80);
    expect(mid.lines[1]).toContain("ab\x1b[7mc\x1b[27m");
  });
});
