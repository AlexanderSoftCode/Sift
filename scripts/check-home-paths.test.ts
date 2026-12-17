import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findHomePathViolations, scanHomePaths } from "./check-home-paths";

// Construct non-allowlisted sample paths dynamically so this test file itself
// passes the lint check without any special-case file exclusion.
const linuxSample = ["", "home", "alice", "projects", "Sift"].join("/");
const macSample = ["", "Users", "alice", "projects", "Sift"].join("/");
const winEscapedSample = ["C:", "Users", "alice", "projects", "Sift"].join("\\\\");
const winRawSample = ["C:", "Users", "alice", "projects", "Sift"].join("\\");
const winForwardSample = ["D:", "Users", "alice", "projects", "Sift"].join("/");

describe("findHomePathViolations", () => {
  test("allows explicit placeholder usernames across Linux, macOS, and Windows paths", () => {
    const content = [
      'const a = "/home/user/projects/Sift";',
      'const b = "/home/u/.config/sift/config.json";',
      'const c = "/Users/user/projects/Sift";',
      'const d = "C:\\\\Users\\\\User\\\\projects\\\\Sift";',
      'const e = "file:///home/user/src/index.ts";',
      'const f = "file:///C:/Users/user/src/index.ts";',
      'const g = "/repo/home/alice/not-a-root-home";',
      `// template literal /home/\${name}/repo and doc /home/<name>`,
    ].join("\n");

    expect(findHomePathViolations("sample.ts", content)).toEqual([]);
  });

  test("flags non-placeholder Linux, macOS, Windows, and OSC 8 file:// home paths", () => {
    const content = [
      `const a = "${linuxSample}";`,
      `const b = "${macSample}";`,
      `const c = "${winEscapedSample}";`,
      `// ${winRawSample}`,
      `const d = "file:///${winForwardSample}";`,
      `expect(out).toContain("\\x1b]8;;file://${linuxSample}/src/agent/loop.ts\\x07");`,
    ].join("\n");

    const violations = findHomePathViolations("fixture.test.ts", content);
    expect(violations.map((v) => [v.line, v.match])).toEqual([
      [1, ["", "home", "alice"].join("/")],
      [2, ["", "Users", "alice"].join("/")],
      [3, ["C:", "Users", "alice"].join("\\\\")],
      [4, ["C:", "Users", "alice"].join("\\")],
      [5, ["D:", "Users", "alice"].join("/")],
      [6, ["", "home", "alice"].join("/")],
    ]);
  });

  test("catches a real username even when an allowlisted placeholder appears earlier on the same line", () => {
    const badSuffix = ["", "home", "user-dev", "repo"].join("/");
    const line = `const pair = ["/home/user/repo", "${badSuffix}"];`;

    const violations = findHomePathViolations("pair.test.ts", line);
    expect(violations.map((v) => [v.line, v.match])).toEqual([
      [1, ["", "home", "user-dev"].join("/")],
    ]);
  });
});

describe("scanHomePaths", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sift-home-paths-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("scans src and scripts in sorted order and ignores other directories", async () => {
    await mkdir(join(root, "src", "cli"), { recursive: true });
    await mkdir(join(root, "scripts"), { recursive: true });
    await mkdir(join(root, "docs"), { recursive: true });

    await Bun.write(join(root, "src", "cli", "ok.ts"), 'export const p = "/home/user/sift";\n');
    await Bun.write(
      join(root, "src", "cli", "bad.test.ts"),
      `export const p = "${linuxSample}";\n`,
    );
    await Bun.write(join(root, "scripts", "tool.ts"), `export const p = "${macSample}";\n`);
    await Bun.write(join(root, "docs", "note.ts"), `export const p = "${linuxSample}";\n`);

    const violations = await scanHomePaths(root);
    expect(violations.map((v) => [v.file, v.line, v.match])).toEqual([
      ["scripts/tool.ts", 1, ["", "Users", "alice"].join("/")],
      ["src/cli/bad.test.ts", 1, ["", "home", "alice"].join("/")],
    ]);
  });
});
