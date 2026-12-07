import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { ToolDefinition } from "../provider/types";
import { ToolError } from "./errors";
import { createGlobTool, executeGlob, GlobArgs, GlobError } from "./glob";
import { ReadTracker } from "./read_tracker";
import { resolveRipgrep } from "./ripgrep";
import { Workspace, WorkspaceError } from "./workspace";

const rg = resolveRipgrep();

describe("glob tool definition", () => {
  const tool = createGlobTool(rg);

  test("satisfies canonical ToolDefinition envelope schema", () => {
    expect(() => ToolDefinition.parse(tool.definition)).not.toThrow();
  });

  test("the advertised JSON schema comes from the same args schema dispatch validates", () => {
    const { $schema: _, ...schema } = z.toJSONSchema(GlobArgs);
    expect(tool.definition.function.parameters).toEqual(schema);
    expect(tool.args).toBe(GlobArgs);
  });
});

describe("GlobArgs", () => {
  test("requires a non-empty pattern", () => {
    expect(GlobArgs.safeParse({ pattern: "*.ts" }).success).toBe(true);
    expect(GlobArgs.safeParse({}).success).toBe(false);
    expect(GlobArgs.safeParse({ pattern: "" }).success).toBe(false);
  });

  test("limit is a positive integer up to 50", () => {
    expect(GlobArgs.safeParse({ pattern: "*", limit: 50 }).success).toBe(true);
    expect(GlobArgs.safeParse({ pattern: "*", limit: 1 }).success).toBe(true);
    expect(GlobArgs.safeParse({ pattern: "*", limit: 0 }).success).toBe(false);
    expect(GlobArgs.safeParse({ pattern: "*", limit: 51 }).success).toBe(false);
    expect(GlobArgs.safeParse({ pattern: "*", limit: 1.5 }).success).toBe(false);
  });
});

describe("executeGlob", () => {
  let tmp: string;
  let root: string;
  let ws: Workspace;

  beforeEach(async () => {
    tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-glob-")));
    root = path.join(tmp, "work");
    await mkdir(root);
    ws = new Workspace(root);
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  async function put(rel: string, ageSeconds = 0, now = Date.now()): Promise<void> {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, "");
    const mtime = new Date(now - ageSeconds * 1000);
    await utimes(abs, mtime, mtime);
  }

  function glob(args: GlobArgs, rgPath = rg): Promise<string> {
    return executeGlob(rgPath, ws, args);
  }

  function lines(output: string): string[] {
    return output.split("\n");
  }

  async function rejection(args: GlobArgs, rgPath = rg): Promise<Error> {
    try {
      await glob(args, rgPath);
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      return err as Error;
    }
    throw new Error(`expected glob(${JSON.stringify(args)}) to reject`);
  }

  describe("matching", () => {
    test("a bare pattern matches at any depth", async () => {
      await put("a.ts", 3);
      await put("src/b.ts", 2);
      await put("src/deep/c.ts", 1);
      await put("readme.md");
      expect(lines(await glob({ pattern: "*.ts" }))).toEqual(["src/deep/c.ts", "src/b.ts", "a.ts"]);
    });

    test("a pattern with a slash is anchored to the search directory", async () => {
      await put("src/a.ts", 2);
      await put("x/src/b.ts", 1);
      expect(await glob({ pattern: "src/*.ts" })).toBe("src/a.ts");
    });

    test("is case-insensitive", async () => {
      await put("Upper.TS");
      expect(await glob({ pattern: "*.ts" })).toBe("Upper.TS");
      expect(await glob({ pattern: "SRC/*.TS" })).toBe("[no files match 'SRC/*.TS' in .]");
      await put("src/lower.ts");
      expect(await glob({ pattern: "SRC/*.TS" })).toBe("src/lower.ts");
    });

    test("a leading slash anchors a bare name to the search directory", async () => {
      await put("a.ts", 1);
      await put("src/b.ts");
      expect(await glob({ pattern: "/*.ts" })).toBe("a.ts");
    });

    test("braces and character classes work", async () => {
      await put("a.ts", 3);
      await put("b.js", 2);
      await put("c.md", 1);
      expect(lines(await glob({ pattern: "*.{ts,js}" }))).toEqual(["b.js", "a.ts"]);
      expect(await glob({ pattern: "[c]*" })).toBe("c.md");
    });

    test("a trailing slash matches folders only, so no files", async () => {
      await put("src/a.ts");
      expect(await glob({ pattern: "src/" })).toBe("[no files match 'src/' in .]");
      expect(await glob({ pattern: "src" })).toBe("[no files match 'src' in .]");
    });

    test("paths under a search path are relative to the workspace root", async () => {
      await put("src/a.ts", 2);
      await put("src/tools/b.ts", 1);
      await put("other/c.ts");
      expect(lines(await glob({ pattern: "*.ts", path: "src" }))).toEqual([
        "src/tools/b.ts",
        "src/a.ts",
      ]);
    });
  });

  describe("ordering and cap", () => {
    test("returns the most recently modified first", async () => {
      await put("old.ts", 30);
      await put("new.ts", 10);
      await put("mid.ts", 20);
      expect(lines(await glob({ pattern: "*.ts" }))).toEqual(["new.ts", "mid.ts", "old.ts"]);
    });

    test("files with the same mtime are ordered by path", async () => {
      const base = Date.now();
      await put("c.ts", 5, base);
      await put("a.ts", 5, base);
      await put("b.ts", 5, base);
      expect(lines(await glob({ pattern: "*.ts" }))).toEqual(["a.ts", "b.ts", "c.ts"]);
    });

    test("exactly at the limit adds no notice", async () => {
      await put("a.ts", 2);
      await put("b.ts", 1);
      expect(lines(await glob({ pattern: "*.ts", limit: 2 }))).toEqual(["b.ts", "a.ts"]);
    });

    test("over the limit keeps the newest and reports the exact total", async () => {
      await put("a.ts", 3);
      await put("b.ts", 2);
      await put("c.ts", 1);
      expect(lines(await glob({ pattern: "*.ts", limit: 2 }))).toEqual([
        "c.ts",
        "b.ts",
        "[showing 2 of 3 files; narrow pattern or path]",
      ]);
    });

    test("caps at 50 when no limit is given", async () => {
      for (let i = 0; i < 51; i++) await put(`f${i}.ts`, i + 1);
      const out = lines(await glob({ pattern: "*.ts" }));
      expect(out).toHaveLength(51);
      expect(out[0]).toBe("f0.ts");
      expect(out[49]).toBe("f49.ts");
      expect(out[50]).toBe("[showing 50 of 51 files; narrow pattern or path]");
    });
  });

  describe("no matches", () => {
    test("names the pattern and the workspace root", async () => {
      await put("a.ts");
      expect(await glob({ pattern: "*.nope" })).toBe("[no files match '*.nope' in .]");
    });

    test("names the search path", async () => {
      await put("src/a.ts");
      expect(await glob({ pattern: "*.nope", path: "src" })).toBe(
        "[no files match '*.nope' in src]",
      );
    });
  });

  describe("ignore rules", () => {
    test("includes dotfiles but never .git", async () => {
      await put(".env", 1);
      await put(".git/config");
      expect(await glob({ pattern: "*" })).toBe(".env");
      expect(await glob({ pattern: "config" })).toBe("[no files match 'config' in .]");
    });

    test("honors .gitignore", async () => {
      await writeFile(path.join(root, ".gitignore"), "build/\n");
      await put("build/out.js");
      await put("src/a.js");
      expect(await glob({ pattern: "*.js" })).toBe("src/a.js");
    });

    test("patterns that also match a folder name never enter an ignored folder", async () => {
      await writeFile(path.join(root, ".gitignore"), "node_modules/\n");
      await put("node_modules/pkg/index.js");
      await put("src/a.js", 1);
      for (const pattern of ["*", "**/*", "node_modules/**", "*.js"]) {
        expect(lines(await glob({ pattern })).filter((p) => p.startsWith("node_modules"))).toEqual(
          [],
        );
      }
    });

    test("a pattern naming an ignored file does not return it", async () => {
      await writeFile(path.join(root, ".gitignore"), "secret.env\n");
      await put("secret.env");
      expect(await glob({ pattern: "secret.env" })).toBe("[no files match 'secret.env' in .]");
    });
  });

  describe("errors", () => {
    test("every glob failure is a model-facing ToolError", async () => {
      const err = await rejection({ pattern: "!*.ts" });
      expect(err).toBeInstanceOf(GlobError);
      expect(err).toBeInstanceOf(ToolError);
      expect(err.name).toBe("GlobError");
    });

    test("rejects a negated pattern", async () => {
      expect((await rejection({ pattern: "!*.ts" })).message).toBe(
        "glob: pattern cannot start with '!'; to exclude files, narrow pattern or path instead",
      );
    });

    test("rejects a pattern containing a null byte", async () => {
      const err = await rejection({ pattern: "a\0b" });
      expect(err).toBeInstanceOf(GlobError);
      expect(err.message).toStartWith("glob: ");
    });

    test("missing directory", async () => {
      const err = await rejection({ pattern: "*", path: "nope" });
      expect(err).toBeInstanceOf(GlobError);
      expect(err.message).toBe("glob: directory not found: nope");
    });

    test("path is a file", async () => {
      await put("a.ts");
      const err = await rejection({ pattern: "*", path: "a.ts" });
      expect(err).toBeInstanceOf(GlobError);
      expect(err.message).toBe("glob: not a directory: a.ts");
    });

    test("path outside the workspace", async () => {
      expect(await rejection({ pattern: "*", path: ".." })).toBeInstanceOf(WorkspaceError);
    });

    test("an invalid glob reports rg's message without its prefix", async () => {
      await put("a.ts");
      const err = await rejection({ pattern: "{a" });
      expect(err).toBeInstanceOf(GlobError);
      expect(err.message).toStartWith("glob: error parsing glob '{a'");
      expect(err.message).not.toContain("rg: ");
    });

    test("a killed search is reported as a timeout", async () => {
      const fake = path.join(tmp, "killed-rg");
      await writeFile(fake, "#!/bin/sh\nkill -KILL $$\n");
      await chmod(fake, 0o755);
      const err = await rejection({ pattern: "*" }, fake);
      expect(err).toBeInstanceOf(GlobError);
      expect(err.message).toBe("glob: search timed out after 10s; narrow pattern or path");
    });

    test("honors ctx.signal and rejects with a non-ToolError when aborted", async () => {
      const ready = path.join(tmp, "ready");
      const fake = path.join(tmp, "slow-rg");
      await writeFile(fake, `#!/bin/sh\necho ok > ${ready}\nexec sleep 30\n`);
      await chmod(fake, 0o755);

      const tool = createGlobTool(fake);
      const ac = new AbortController();
      const pending = tool.execute(
        { ws, reads: new ReadTracker(), signal: ac.signal },
        { pattern: "*" },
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

    describe("unreadable search directory", () => {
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
        const err = await rejection({ pattern: "*", path: "locked" });
        expect(err).toBeInstanceOf(GlobError);
        expect(err.message).toBe("glob: permission denied: locked");
      });
    });
  });
});
