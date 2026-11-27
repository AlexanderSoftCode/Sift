import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compileGlob, typePrefilter } from "./glob-match";
import { resolveRipgrep, runRipgrep } from "./ripgrep";

const rg = resolveRipgrep();

const FILES = [
  "a.ts",
  "A.TS",
  "b.test.ts",
  "src/c.ts",
  "src/deep/d.test.ts",
  "src/deep/e.tsx",
  "src/x.js",
  ".hidden.ts",
  "Makefile",
  "makefile.bak",
  "foo",
  "dir.ts/inner.md",
  "weird name.ts",
  "a-b_c.d.e",
  "café.ts",
];

const GLOBS = [
  "*.ts",
  "*.TS",
  "**/*.ts",
  "src/**/*.test.ts",
  "src/*.ts",
  "*.{ts,tsx}",
  "{a,b}*",
  "src/{c,x}.*",
  "{src/c,src/x}.*",
  "*.t?",
  "makefile",
  "MAKEFILE*",
  "foo",
  "**/foo",
  "src/**",
  "**",
  "*",
  ".*",
  "[ab].ts",
  "weird name.ts",
  "dir.ts",
  "dir.ts/*",
  "*.d.e",
  "*.{ts",
  "CAFÉ.ts",
  "*É.TS",
];

describe("typePrefilter", () => {
  let root: string;
  let all: string[];

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "sift-glob-match-"));
    for (const file of FILES) {
      await mkdir(path.join(root, path.dirname(file)), { recursive: true });
      await writeFile(path.join(root, file), "x\n");
    }
    all = await listFiles([]);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function listFiles(extra: string[]): Promise<string[]> {
    const result = await runRipgrep(rg, ["--files", "--null", ...extra], root);
    if (result.kind === "error") throw new Error(result.stderr);
    return result.kind === "ok" ? result.stdout.split("\0").filter(Boolean).sort() : [];
  }

  test.each(GLOBS)("never drops a file that compileGlob keeps: %s", async (glob) => {
    const keep = compileGlob(glob);
    const expected = all.filter(keep);
    const prefiltered = await listFiles(typePrefilter(glob));
    expect(prefiltered.filter(keep)).toEqual(expected);
  });

  test("narrows the search for a plain extension glob", async () => {
    expect(await listFiles(typePrefilter("*.ts"))).not.toContain("src/x.js");
  });
});
