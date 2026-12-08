import { describe, expect, test } from "bun:test";
import { renderMarkdown } from "./markdown";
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
      workspaceRoot: "/home/saro/projects/Sift",
      cols: 80,
    });
    expect(out).toContain("\x1b]8;;file:///home/saro/projects/Sift/src/agent/loop.ts\x07");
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
