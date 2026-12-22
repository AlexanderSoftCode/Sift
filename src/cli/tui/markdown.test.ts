import { describe, expect, test } from "bun:test";
import { renderMarkdown } from "./markdown";
import { MainScreen } from "./screen";
import { TestScreen } from "./test_screen";
import { formatFileChange } from "./theme";

describe("renderMarkdown", () => {
  test("styles inline backtick spans with a distinct accent pill", () => {
    const out = renderMarkdown("Run `bun test` now.", {
      workspaceRoot: "/repo",
      cols: 80,
    });
    expect(out).toContain("\x1b[48;5;236;38;5;215mbun test\x1b[0m");
    expect(Bun.stripANSI(out)).toBe("  Run bun test now.");
  });

  test("renders relative markdown links as clickable OSC 8 file:// hyperlinks", () => {
    const out = renderMarkdown("See [loop.ts](src/agent/loop.ts#L42).", {
      workspaceRoot: "/home/user/projects/Sift",
      cols: 80,
    });
    expect(out).toContain("\x1b]8;;file:///home/user/projects/Sift/src/agent/loop.ts\x07");
    expect(Bun.stripANSI(out)).toContain("loop.ts:42");
  });

  test("renders fenced code blocks with language header and left gutter", () => {
    const out = renderMarkdown("```ts\nconst x = 1;\n```", {
      workspaceRoot: "/repo",
      cols: 80,
    });
    const plain = Bun.stripANSI(out);
    expect(plain).toContain("  ╭─ ts");
    expect(plain).toContain("  │ const x = 1;");
    expect(plain).toContain("  ╰──");
  });

  test("leaves symmetric 2-col left and right padding, scales with terminal width, and word-wraps bullet lists", () => {
    const md =
      "- **The honest limit:** bash runs as the user, so a prompt injection defeats name-based refusal rather than being a real sandbox boundary.";
    const narrow = Bun.stripANSI(renderMarkdown(md, { workspaceRoot: "/repo", cols: 70 })).split(
      "\n",
    );
    expect(narrow.length).toBeGreaterThan(1);
    for (const line of narrow) {
      expect(line).toStartWith("  ");
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(68); // 70 - 2 right padding
    }
    expect(narrow[0]).toStartWith("  • ");
    expect(narrow[1]).toStartWith("    ");
    expect(narrow.join(" ")).not.toContain("refusa l");

    // Wide terminal uses full width minus symmetric 2-col padding rather than capping artificially
    const wide = Bun.stripANSI(renderMarkdown(md, { workspaceRoot: "/repo", cols: 130 })).split(
      "\n",
    );
    expect(wide[0]).toStartWith("  • ");
    expect(Bun.stringWidth(wide[0] ?? "")).toBeGreaterThan(100);
    expect(Bun.stringWidth(wide[0] ?? "")).toBeLessThanOrEqual(128);
  });
});

describe("formatFileChange", () => {
  test("renders clickable file link, +N -M counts, and green/red diff highlights", () => {
    const lines = formatFileChange(
      {
        path: "src/app.ts",
        absPath: "/repo/src/app.ts",
        kind: "edit",
        before: "const a = 1;\nconst b = 2;\n",
        after: "const a = 1;\nconst b = 3;\nconst c = 4;\n",
        startLine: 2,
      },
      90,
    );
    const joined = lines.join("\n");
    // OSC 8 file link
    expect(joined).toContain("\x1b]8;;file:///repo/src/app.ts\x07");
    // Green background for additions, red background for removals
    expect(joined).toContain("\x1b[48;2;18;54;32m");
    expect(joined).toContain("\x1b[48;2;64;22;28m");
    const plain = Bun.stripANSI(joined);
    expect(plain).toContain("edited src/app.ts:2");
    expect(plain).toContain("+2 -1");
    expect(plain).toContain("- const b = 2;");
    expect(plain).toContain("+ const b = 3;");
    expect(plain).toContain("+ const c = 4;");
  });
});

describe("renderMarkdown block layout", () => {
  const plain = (md: string, cols = 60) =>
    Bun.stripANSI(renderMarkdown(md, { workspaceRoot: "/repo", cols })).split("\n");

  test("nested list items start on their own row and wrap under their own text", () => {
    const out = plain(
      "- `src/inventory.ts`\n  - a nested item long enough to wrap past the sixty column terminal edge\n- next",
    );
    expect(out[0]).toBe("  • src/inventory.ts");
    expect(out[1]).toStartWith("    • a nested item");
    expect(out[2]).toStartWith("      ");
    expect(out.at(-1)).toBe("  • next");
    for (const line of out) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(58);
  });

  test("ordered lists keep their numbers", () => {
    expect(plain("3. three\n4. four")).toEqual(["  3. three", "  4. four"]);
  });

  test("tables render as aligned columns without raw pipes", () => {
    expect(plain("| Name | Qty |\n|:--|--:|\n| apple | 3 |\n")).toEqual([
      "  Name  │ Qty",
      "  ──────┼────",
      "  apple │   3",
    ]);
  });

  test("long fenced code lines wrap inside the right padding and tabs expand", () => {
    const out = plain(`\`\`\`\n${"x".repeat(80)}\n\tindented\n\`\`\``);
    for (const line of out) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(58);
    expect(
      out
        .filter((l) => l.includes("x"))
        .join("")
        .replaceAll(/[ │]/g, ""),
    ).toBe("x".repeat(80));
    expect(out).toContain("  │   indented");
  });

  test("long fenced code lines break at spaces and keep their indentation, like the diff view", () => {
    const code =
      "    const appliedPercent = Math.min(Math.max(bestPercent, 0), 100); // never below zero";
    const out = plain(`\`\`\`ts\n${code}\n\`\`\``);
    const body = out.filter((l) => l.startsWith("  │ ")).map((l) => l.slice(4));
    expect(body.length).toBeGreaterThan(1);
    expect(body[0]?.startsWith("    const ")).toBe(true);
    const shown = body.flatMap((row) => row.trim().split(" "));
    expect(shown).toEqual(code.trim().split(" "));
  });
});

describe("styles that span rows", () => {
  const CODE = "bg:236 fg:215";
  // The styled words are in capitals, everything around them is not.
  test.each([
    ["inline code", "- some text `STOCK <= THRESHOLD OR MORE` end", CODE],
    ["inline code in a table", "| a | b |\n|--|--|\n| `STOCK <= THRESHOLD OR MORE` | b |", CODE],
    ["inline code in a quote", "> some text `STOCK <= THRESHOLD OR MORE` end", CODE],
    ["inline code in bold", "some text **`STOCK <= THRESHOLD OR MORE`** end", `${CODE} bold`],
    ["bold", "- some text **STOCK UNDER THRESHOLD OR MORE** end", "bold"],
    ["bold over a line break", "- some **STOCK\n  THRESHOLD** end", "bold"],
    ["strikethrough", "- some ~~STOCK UNDER THRESHOLD OR MORE~~ end", "fg:244 strikethrough"],
    ["a link", "- some [STOCK UNDER THRESHOLD OR MORE](https://e.com) end", "fg:80 underline"],
  ])("%s keeps its style on every row and off the margins", async (_, md, style) => {
    const term = new TestScreen(30, 12);
    const screen = new MainScreen(term);
    const check = async () => {
      const rows = await term.cells();
      const styled = rows.filter((row) => row.some((c) => /[A-Z]/.test(c.char)));
      expect(styled.length).toBeGreaterThan(1);
      const capitals = styled.flat().filter((c) => /[A-Z]/.test(c.char));
      expect([...new Set(capitals.map((c) => c.style))]).toEqual([style]);
      for (const row of rows) {
        const text = row.map((c) => c.char).join("");
        const margins = [
          ...row.slice(0, text.length - text.trimStart().length),
          ...row.slice(text.trimEnd().length),
        ];
        // Bold and text color don't show on a blank cell.
        expect(margins.filter((c) => /bg|underline|strikethrough/.test(c.style))).toEqual([]);
      }
    };

    for (let end = 1; end <= md.length; end++) {
      const lines = renderMarkdown(md.slice(0, end), { workspaceRoot: "/repo", cols: 30 });
      screen.render([...lines.split("\n"), "", "footer"]);
    }
    await check();
    screen.render([...renderMarkdown(md, { workspaceRoot: "/repo", cols: 30 }).split("\n")], {
      full: true,
    });
    await check();
  });

  test("a link over a line break leaves the next row's indent out of the link", () => {
    const rows = renderMarkdown("- some [one\n  two](https://e.com) end", {
      workspaceRoot: "/repo",
      cols: 30,
    }).split("\n");
    const open = "\x1b]8;;https://e.com\x07";
    const close = "\x1b]8;;\x07";
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.split(open)).toHaveLength(2);
      expect(row.lastIndexOf(close)).toBeGreaterThan(row.indexOf(open));
    }
  });
});

describe("text after a nested span", () => {
  // The outer text is in capitals, the nested span is not.
  test.each([
    ["code in a heading", "## BEFORE `code` AFTER", "fg:253 bold"],
    ["code in bold", "**BEFORE `code` AFTER**", "bold"],
    ["code in a link", "[BEFORE `code` AFTER](https://e.com)", "fg:80 underline"],
    ["code in a table header", "| BEFORE `code` AFTER |\n|--|\n| x |", "bold"],
    ["bold in a quote", "> BEFORE **bold** AFTER", "fg:244"],
    ["wrapped code in a quote", "> BEFORE `code that is long enough to wrap` AFTER", "fg:244"],
  ])("%s keeps the outer style", async (_, md, style) => {
    const term = new TestScreen(30, 8);
    new MainScreen(term).render(
      renderMarkdown(md, { workspaceRoot: "/repo", cols: 30 }).split("\n"),
    );
    const capitals = (await term.cells()).flat().filter((c) => /[A-Z]/.test(c.char));
    expect(capitals.map((c) => c.char).join("")).toBe("BEFOREAFTER");
    expect([...new Set(capitals.map((c) => c.style))]).toEqual([style]);
  });
});

describe("formatFileChange wrapping", () => {
  const change = (before: string, after: string) => ({
    path: "a.ts",
    absPath: "/repo/a.ts",
    kind: "edit" as const,
    before,
    after,
  });
  const plain = (lines: string[]) => lines.map((l) => Bun.stripANSI(l));

  test("long lines wrap at spaces inside the 2-col padding, at any width", () => {
    const sentence = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    for (const cols of [60, 200]) {
      const out = plain(formatFileChange(change("old\n", `${sentence}\n`), cols));
      for (const line of out) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(cols - 2);
      const added = out.filter((l) => /^ {2} {3,}\d* \+ /.test(l) && !l.includes("old"));
      const text = added.map((l) => l.replace(/^ {2} *\d* \+ /, "").trimEnd()).join(" ");
      expect(text).toBe(sentence);
      expect(out.some((l) => l.endsWith("…"))).toBe(false);
    }
  });

  test("the line number shows on the first row only; the sign and background repeat", () => {
    const long = `    ${Array.from({ length: 30 }, (_, i) => `token${i}`).join(" ")}`;
    const raw = formatFileChange(change(`${long}\n`, "short\n"), 60);
    const removed = raw.filter((l) => l.includes("\x1b[48;2;64;22;28m"));
    expect(removed.length).toBeGreaterThan(1);
    const rows = plain(removed);
    expect(rows[0]).toMatch(/^ {2} {3}1 - {5}token0 /);
    for (const row of rows.slice(1)) expect(row).toMatch(/^ {2} {4} - token/);
  });

  test("the row budget never cuts a line partway", () => {
    const line = (n: number) => `line${n} ${"x ".repeat(40)}`.trimEnd();
    const after = Array.from({ length: 10 }, (_, i) => line(i)).join("\n");
    const out = plain(formatFileChange(change("", `${after}\n`), 60, 7));
    const body = out.slice(1, -1);
    expect(body).toHaveLength(6);
    expect(body.filter((l) => /\d \+ line/.test(l))).toHaveLength(3);
    expect(out.at(-1)).toBe("  … +7 more diff lines");
  });
});
