import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { ToolDefinition } from "../provider/types";
import { ToolError } from "./errors";
import { createGrepTool, executeGrep, GrepArgs, GrepError } from "./grep";
import { ReadTracker } from "./read_tracker";
import { resolveRipgrep } from "./ripgrep";
import { Workspace, WorkspaceError } from "./workspace";

const rg = resolveRipgrep();

describe("grep tool definition", () => {
  const tool = createGrepTool(rg);

  test("satisfies canonical ToolDefinition envelope schema", () => {
    expect(() => ToolDefinition.parse(tool.definition)).not.toThrow();
  });

  test("the advertised JSON schema comes from the same args schema dispatch validates", () => {
    const { $schema: _, ...schema } = z.toJSONSchema(GrepArgs);
    expect(tool.definition.function.parameters).toEqual(schema);
    expect(tool.args).toBe(GrepArgs);
  });
});

describe("GrepArgs", () => {
  test("requires a non-empty pattern", () => {
    expect(GrepArgs.safeParse({ pattern: "foo" }).success).toBe(true);
    expect(GrepArgs.safeParse({}).success).toBe(false);
    expect(GrepArgs.safeParse({ pattern: "" }).success).toBe(false);
  });

  test("output_mode is one of three modes", () => {
    for (const output_mode of ["files_with_matches", "count", "content"]) {
      expect(GrepArgs.safeParse({ pattern: "x", output_mode }).success).toBe(true);
    }
    expect(GrepArgs.safeParse({ pattern: "x", output_mode: "lines" }).success).toBe(false);
  });

  test("context is an integer from 0 to 10", () => {
    expect(GrepArgs.safeParse({ pattern: "x", context: 0 }).success).toBe(true);
    expect(GrepArgs.safeParse({ pattern: "x", context: 10 }).success).toBe(true);
    expect(GrepArgs.safeParse({ pattern: "x", context: 11 }).success).toBe(false);
    expect(GrepArgs.safeParse({ pattern: "x", context: -1 }).success).toBe(false);
    expect(GrepArgs.safeParse({ pattern: "x", context: 1.5 }).success).toBe(false);
  });

  test("glob must be non-empty when given", () => {
    expect(GrepArgs.safeParse({ pattern: "x", glob: "" }).success).toBe(false);
  });
});

describe("executeGrep", () => {
  let tmp: string;
  let root: string;
  let ws: Workspace;

  beforeEach(async () => {
    tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-grep-")));
    root = path.join(tmp, "work");
    await mkdir(root);
    ws = new Workspace(root);
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  async function put(rel: string, content: string | Uint8Array = "foo\n"): Promise<void> {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }

  function grep(args: GrepArgs, rgPath = rg): Promise<string> {
    return executeGrep(rgPath, ws, args);
  }

  function lines(output: string): string[] {
    return output.split("\n");
  }

  async function rejection(args: GrepArgs, rgPath = rg): Promise<Error> {
    try {
      await grep(args, rgPath);
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      return err as Error;
    }
    throw new Error(`expected grep(${JSON.stringify(args)}) to reject`);
  }

  describe("files_with_matches (default)", () => {
    test("lists matching files sorted by path", async () => {
      await put("src/b.ts");
      await put("a.ts");
      await put("src/a.ts");
      await put("other.ts", "bar\n");
      expect(lines(await grep({ pattern: "foo" }))).toEqual(["a.ts", "src/a.ts", "src/b.ts"]);
    });

    test("order is stable across runs", async () => {
      for (let i = 0; i < 60; i++) await put(`d${i % 7}/f${i}.ts`);
      const first = await grep({ pattern: "foo" });
      for (let i = 0; i < 5; i++) expect(await grep({ pattern: "foo" })).toBe(first);
    });

    test("sorts by code unit, not locale: uppercase before lowercase", async () => {
      await put("a.ts");
      await put("B.ts");
      await put("_c.ts");
      expect(lines(await grep({ pattern: "foo" }))).toEqual(["B.ts", "_c.ts", "a.ts"]);
    });

    test("paths under a search path are relative to the workspace root", async () => {
      await put("src/tools/a.ts");
      await put("other/b.ts");
      expect(await grep({ pattern: "foo", path: "src" })).toBe("src/tools/a.ts");
    });

    test("caps at 100 and reports the exact total", async () => {
      for (let i = 0; i < 103; i++) await put(`f${String(i).padStart(3, "0")}.ts`);
      const out = lines(await grep({ pattern: "foo" }));
      expect(out).toHaveLength(101);
      expect(out[99]).toBe("f099.ts");
      expect(out[100]).toBe("[showing 100 of 103 files; narrow pattern, path or glob]");
    });

    test("exactly at the cap adds no notice", async () => {
      for (let i = 0; i < 100; i++) await put(`f${i}.ts`);
      expect(lines(await grep({ pattern: "foo" }))).toHaveLength(100);
    });
  });

  describe("count", () => {
    test("counts matching lines per file, sorted by path", async () => {
      await put("b.ts", "foo foo\nfoo\nbar\n");
      await put("a.ts", "foo\n");
      expect(lines(await grep({ pattern: "foo", output_mode: "count" }))).toEqual([
        "a.ts:1",
        "b.ts:2",
      ]);
    });

    test("sorts by path, not by the joined 'path:N' line", async () => {
      await put("a.ts");
      await put("a", "foo\nfoo\n");
      await put("B.ts");
      expect(lines(await grep({ pattern: "foo", output_mode: "count" }))).toEqual([
        "B.ts:1",
        "a:2",
        "a.ts:1",
      ]);
    });

    test("caps at 100 files", async () => {
      for (let i = 0; i < 101; i++) await put(`f${String(i).padStart(3, "0")}.ts`);
      const out = lines(await grep({ pattern: "foo", output_mode: "count" }));
      expect(out).toHaveLength(101);
      expect(out[100]).toBe("[showing 100 of 101 files; narrow pattern, path or glob]");
    });
  });

  describe("content", () => {
    test("groups matching lines under each file with line numbers", async () => {
      await put("b.ts", "x\nfoo b\n");
      await put("a.ts", "foo a\ny\nfoo again\n");
      expect(await grep({ pattern: "foo", output_mode: "content" })).toBe(
        "a.ts\n1:foo a\n3:foo again\n\nb.ts\n2:foo b",
      );
    });

    test("shows context lines with '-' and separates distant hunks", async () => {
      await put("a.ts", "1\nfoo\n3\n4\n5\n6\nfoo\n8\n");
      expect(await grep({ pattern: "foo", output_mode: "content", context: 1 })).toBe(
        "a.ts\n1-1\n2:foo\n3-3\n--\n6-6\n7:foo\n8-8",
      );
    });

    test("caps at 100 matching lines; context does not count and the total is exact", async () => {
      await put("a.ts", Array.from({ length: 60 }, () => "foo\nctx").join("\n"));
      await put("b.ts", Array.from({ length: 60 }, () => "foo\nctx").join("\n"));
      const out = await grep({ pattern: "foo", output_mode: "content", context: 1 });
      const body = lines(out);
      expect(body.filter((l) => /^\d+:/.test(l))).toHaveLength(100);
      expect(body.at(-1)).toBe(
        "[showing 100 of 120 matching lines in 2 files; narrow pattern, path or glob]",
      );
      expect(body.at(-3)).toBe("80-ctx");
    });

    test("caps total size at 20,000 chars, stopping before a whole match", async () => {
      const long = "x".repeat(400);
      await put("a.ts", Array.from({ length: 100 }, () => `foo${long}`).join("\n"));
      const out = await grep({ pattern: "foo", output_mode: "content" });
      const body = lines(out);
      const notice = body.at(-1) ?? "";
      const shown = body.filter((l) => /^\d+:foo/.test(l)).length;
      expect(shown).toBeGreaterThan(0);
      expect(shown).toBeLessThan(100);
      expect(notice).toBe(
        `[showing ${shown} of 100 matching lines in 1 files; narrow pattern, path or glob]`,
      );
      expect(out.length - notice.length - 2).toBeLessThanOrEqual(20_000);
      expect(body.at(-3)).toBe(`${shown}:foo${long}`);
    });

    test("the size cap never shows a match without its trailing context", async () => {
      const long = "x".repeat(400);
      const unit = ["foo", `${long}a`, `${long}b`, `${long}c`, `${long}d`].join("\n");
      await put("a.ts", Array.from({ length: 30 }, () => unit).join("\n"));
      const out = await grep({ pattern: "foo", output_mode: "content", context: 2 });
      const body = lines(out);
      const matches = body.filter((l) => /^\d+:foo$/.test(l));
      const lastMatch = Number(matches.at(-1)?.split(":")[0]);
      expect(matches.length).toBeLessThan(30);
      expect(out.length - (body.at(-1)?.length ?? 0) - 2).toBeLessThanOrEqual(20_000);
      expect(body.at(-4)).toBe(`${lastMatch + 1}-${long}a`);
      expect(body.at(-3)).toBe(`${lastMatch + 2}-${long}b`);
    });

    test("cuts long lines", async () => {
      await put("min.js", `${"x".repeat(5000)}foo\n`);
      const out = await grep({ pattern: "foo", output_mode: "content" });
      expect(out.length).toBeLessThan(600);
      expect(out).toContain("[... omitted end of long line]");
    });

    test("strips CRLF line endings and lets $ match before them", async () => {
      await put("win.ts", "a foo\r\nb\r\n");
      expect(await grep({ pattern: "foo$", output_mode: "content" })).toBe("win.ts\n1:a foo");
    });

    test("file names containing ':' and digits are parsed correctly", async () => {
      await put("a:1:b.ts", "foo\n");
      expect(await grep({ pattern: "foo", output_mode: "content" })).toBe("a:1:b.ts\n1:foo");
    });
  });

  describe("pattern", () => {
    test("a pattern starting with '-' is a pattern, not a flag", async () => {
      await put("a.ts", "--version\n-foo\n");
      expect(await grep({ pattern: "--version" })).toBe("a.ts");
      expect(await grep({ pattern: "-foo", output_mode: "content" })).toBe("a.ts\n2:-foo");
    });

    test("is case-sensitive unless case_insensitive is set", async () => {
      await put("a.ts", "FOO\n");
      expect(await grep({ pattern: "foo" })).toBe("[no matches for 'foo' in .]");
      expect(await grep({ pattern: "foo", case_insensitive: true })).toBe("a.ts");
    });

    test("uses regex syntax", async () => {
      await put("a.ts", "fn handleClick() {}\n");
      await put("b.ts", "fn other() {}\n");
      expect(await grep({ pattern: "fn \\w+Click\\(" })).toBe("a.ts");
    });
  });

  describe("glob filter", () => {
    test("a bare glob matches at any depth, case-insensitively", async () => {
      await put("a.ts");
      await put("src/sub/B.TS");
      await put("src/c.js");
      expect(lines(await grep({ pattern: "foo", glob: "*.ts" }))).toEqual(["a.ts", "src/sub/B.TS"]);
    });

    test("a glob with a slash is anchored to the search directory", async () => {
      await put("src/a.ts");
      await put("x/src/b.ts");
      expect(await grep({ pattern: "foo", glob: "src/*.ts" })).toBe("src/a.ts");
      expect(await grep({ pattern: "foo", glob: "**/src/*.ts" })).toBe("src/a.ts\nx/src/b.ts");
    });

    test("braces work, including braces that span folders", async () => {
      await put("a.ts");
      await put("b.js");
      await put("src/c.md");
      expect(await grep({ pattern: "foo", glob: "*.{ts,js}" })).toBe("a.ts\nb.js");
      expect(await grep({ pattern: "foo", glob: "{src/*.md,*.js}" })).toBe("b.js\nsrc/c.md");
    });

    test("names containing ':' or '[' still match", async () => {
      await put("include:js");
      await put("[x].ts");
      await put("y.ts");
      expect(await grep({ pattern: "foo", glob: "include:js" })).toBe("include:js");
      expect(await grep({ pattern: "foo", glob: "[[]x].ts" })).toBe("[x].ts");
    });

    test("applies to every output mode", async () => {
      await put("a.ts");
      await put("b.js");
      expect(await grep({ pattern: "foo", glob: "*.js", output_mode: "count" })).toBe("b.js:1");
      expect(await grep({ pattern: "foo", glob: "*.js", output_mode: "content" })).toBe(
        "b.js\n1:foo",
      );
    });
  });

  describe("ignore rules", () => {
    test("includes dotfiles but never .git", async () => {
      await put(".env");
      await put(".git/config");
      expect(await grep({ pattern: "foo" })).toBe(".env");
    });

    test("honors .gitignore", async () => {
      await writeFile(path.join(root, ".gitignore"), "build/\nsecret.env\n");
      await put("build/out.js");
      await put("secret.env");
      await put("src/a.js");
      expect(await grep({ pattern: "foo" })).toBe("src/a.js");
    });

    test("no glob reaches into an ignored folder or names an ignored file", async () => {
      await writeFile(path.join(root, ".gitignore"), "node_modules/\nsecret.env\n");
      await put("node_modules/pkg/index.js");
      await put("secret.env");
      await put("src/a.js");
      for (const glob of ["*", "**/*", "node_modules/**", "*.js", "index.js", "secret.env"]) {
        const out = await grep({ pattern: "foo", glob });
        expect(out).not.toContain("node_modules");
        expect(out).not.toContain("secret.env");
      }
    });

    test("skips binary files the same way in every mode", async () => {
      await put("bin.dat", new Uint8Array([0x66, 0x6f, 0x6f, 0x00, 0x0a]));
      await put("a.ts");
      expect(await grep({ pattern: "foo" })).toBe("a.ts");
      expect(await grep({ pattern: "foo", output_mode: "count" })).toBe("a.ts:1");
      expect(await grep({ pattern: "foo", output_mode: "content" })).toBe("a.ts\n1:foo");
    });
  });

  describe("single file path", () => {
    test("searches only that file", async () => {
      await put("src/a.ts", "x\nfoo\n");
      await put("src/sub/a.ts");
      await put("src/b.ts");
      expect(await grep({ pattern: "foo", path: "src/a.ts" })).toBe("src/a.ts");
      expect(await grep({ pattern: "foo", path: "src/a.ts", output_mode: "content" })).toBe(
        "src/a.ts\n2:foo",
      );
    });

    test("file names with glob characters are matched literally", async () => {
      await put("we[i]rd*.ts");
      await put("weird.ts");
      expect(await grep({ pattern: "foo", path: "we[i]rd*.ts" })).toBe("we[i]rd*.ts");
    });

    test("a binary file has no matches in any mode", async () => {
      await put("bin.dat", new Uint8Array([0x66, 0x6f, 0x6f, 0x00, 0x0a]));
      for (const output_mode of ["files_with_matches", "count", "content"] as const) {
        expect(await grep({ pattern: "foo", path: "bin.dat", output_mode })).toBe(
          "[no matches for 'foo' in bin.dat]",
        );
      }
    });

    test("a gitignored file named as path is still searched", async () => {
      await writeFile(path.join(root, ".gitignore"), "secret.env\n");
      await put("secret.env");
      expect(await grep({ pattern: "foo", path: "secret.env" })).toBe("secret.env");
      expect(await grep({ pattern: "foo" })).not.toContain("secret.env");
    });

    test("a FIFO is neither a file nor a directory", async () => {
      Bun.spawnSync(["mkfifo", path.join(root, "pipe")]);
      const err = await rejection({ pattern: "foo", path: "pipe" });
      expect(err).toBeInstanceOf(GrepError);
      expect(err.message).toBe("grep: pipe is not a file or directory");
    });

    test("a glob with a file path is an error, even one that would match", async () => {
      await put("src/foo.ts");
      for (const glob of ["src/*.ts", "*.ts", "*.js"]) {
        const err = await rejection({ pattern: "foo", path: "src/foo.ts", glob });
        expect(err).toBeInstanceOf(GrepError);
        expect(err.message).toBe(
          "grep: glob only applies to a directory, but src/foo.ts is a file; drop glob",
        );
      }
    });
  });

  describe("no matches", () => {
    test("names the pattern and the search path", async () => {
      await put("src/a.ts");
      expect(await grep({ pattern: "nope" })).toBe("[no matches for 'nope' in .]");
      expect(await grep({ pattern: "nope", path: "src" })).toBe("[no matches for 'nope' in src]");
    });

    test("a glob that matches no file", async () => {
      await put("a.ts");
      expect(await grep({ pattern: "foo", glob: "*.nope" })).toBe("[no matches for 'foo' in .]");
    });
  });

  describe("errors", () => {
    test("every grep failure is a model-facing ToolError", async () => {
      const err = await rejection({ pattern: "a\0b" });
      expect(err).toBeInstanceOf(GrepError);
      expect(err).toBeInstanceOf(ToolError);
      expect(err.name).toBe("GrepError");
    });

    test("rejects null bytes in pattern or glob", async () => {
      expect((await rejection({ pattern: "a\0b" })).message).toBe(
        "grep: pattern contains a null byte",
      );
      expect((await rejection({ pattern: "a", glob: "*\0" })).message).toBe(
        "grep: glob contains a null byte",
      );
    });

    test("rejects a negated glob", async () => {
      expect((await rejection({ pattern: "a", glob: "!*.ts" })).message).toBe(
        "grep: glob cannot start with '!'; to exclude files, narrow glob or path instead",
      );
    });

    test("rejects context outside content mode", async () => {
      expect((await rejection({ pattern: "a", context: 2 })).message).toBe(
        "grep: context only applies to output_mode 'content'",
      );
    });

    test("allows context 0 outside content mode", async () => {
      await put("a.ts");
      expect(await grep({ pattern: "foo", context: 0 })).toBe("a.ts");
      expect(await grep({ pattern: "foo", context: 0, output_mode: "count" })).toBe("a.ts:1");
    });

    test("an invalid regex reports rg's message without its prefix", async () => {
      await put("a.ts");
      const err = await rejection({ pattern: "foo(" });
      expect(err).toBeInstanceOf(GrepError);
      expect(err.message).toStartWith("grep: regex parse error:");
      expect(err.message).toContain("unclosed group");
      expect(err.message).not.toContain("rg: ");
    });

    test("an invalid glob is reported", async () => {
      await put("a.ts");
      const err = await rejection({ pattern: "foo", glob: "{a" });
      expect(err).toBeInstanceOf(GrepError);
      expect(err.message).toStartWith("grep: error parsing glob '{a'");
    });

    test("missing path", async () => {
      expect((await rejection({ pattern: "a", path: "nope" })).message).toBe(
        "grep: path not found: nope",
      );
    });

    test("path outside the workspace", async () => {
      expect(await rejection({ pattern: "a", path: ".." })).toBeInstanceOf(WorkspaceError);
    });

    test("a killed search is reported as a timeout", async () => {
      const fake = path.join(tmp, "killed-rg");
      await writeFile(fake, "#!/bin/sh\nkill -KILL $$\n");
      await chmod(fake, 0o755);
      const err = await rejection({ pattern: "a" }, fake);
      expect(err).toBeInstanceOf(GrepError);
      expect(err.message).toBe("grep: search timed out after 10s; narrow pattern, path or glob");
    });

    test("honors ctx.signal and rejects with a non-ToolError when aborted", async () => {
      const ready = path.join(tmp, "ready");
      const fake = path.join(tmp, "slow-rg");
      await writeFile(fake, `#!/bin/sh\necho ok > ${ready}\nexec sleep 30\n`);
      await chmod(fake, 0o755);

      const tool = createGrepTool(fake);
      const ac = new AbortController();
      const pending = tool.execute(
        { ws, reads: new ReadTracker(), signal: ac.signal },
        { pattern: "a" },
      );

      while (!(await Bun.file(ready).exists())) {
        await Bun.sleep(10);
      }
      ac.abort(new Error("cancelled"));

      let caught: unknown;
      try {
        await pending;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(ToolError);
      expect((caught as Error).message).toBe("cancelled");
    });

    describe("unreadable path", () => {
      const asRoot = process.getuid?.() === 0;
      let locked: string;

      beforeEach(async () => {
        locked = path.join(root, "locked");
        await put("locked/a.ts");
        await chmod(locked, 0o000);
      });

      afterEach(async () => {
        await chmod(locked, 0o755);
      });

      test.skipIf(asRoot)("reports permission denied", async () => {
        const err = await rejection({ pattern: "a", path: "locked" });
        expect(err).toBeInstanceOf(GrepError);
        expect(err.message).toBe("grep: permission denied: locked");
      });
    });
  });
});
