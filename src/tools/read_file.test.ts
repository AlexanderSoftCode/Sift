import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, truncate } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { ToolDefinition } from "../provider/types";
import { executeReadFile, ReadFileArgs, ReadFileError, readFileTool } from "./read_file";
import { ReadTracker } from "./read_tracker";
import type { ToolContext } from "./registry";
import { Workspace, WorkspaceError } from "./workspace";

const isRoot = process.getuid?.() === 0;

describe("readFileTool definition", () => {
  test("satisfies canonical ToolDefinition envelope schema", () => {
    expect(() => ToolDefinition.parse(readFileTool.definition)).not.toThrow();
  });

  test("the advertised JSON schema comes from the same args schema dispatch validates", () => {
    const { $schema: _, ...schema } = z.toJSONSchema(ReadFileArgs);
    expect(readFileTool.definition.function.parameters).toEqual(schema);
    expect(readFileTool.args).toBe(ReadFileArgs);
  });
});

describe("readFileArgs argument parsing and validation", () => {
  test("requires 'path' and treats other fields as optional", () => {
    const validMinimal = ReadFileArgs.safeParse({ path: "src/index.ts" });
    expect(validMinimal.success).toBe(true);

    const missingPath = ReadFileArgs.safeParse({});
    expect(missingPath.success).toBe(false);

    const missingPathWithOptionals = ReadFileArgs.safeParse({
      offset: 1,
      limit: 10,
    });
    expect(missingPathWithOptionals.success).toBe(false);
  });

  test("rejects an empty path", () => {
    expect(ReadFileArgs.safeParse({ path: "" }).success).toBe(false);
  });
});

describe("executeReadFile", () => {
  let tmp: string;
  let root: string;
  let ws: Workspace;
  let ctx: ToolContext;

  beforeEach(async () => {
    // realpath because os.tmpdir() is itself a symlink on macOS (/var -> /private/var)
    tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-read-")));
    root = path.join(tmp, "work");
    await mkdir(path.join(root, "src"), { recursive: true });
    ws = new Workspace(root);
    ctx = { ws, reads: new ReadTracker() };
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  async function write(rel: string, content: string | Uint8Array): Promise<void> {
    await Bun.write(path.join(root, rel), content);
  }

  async function rejection(args: ReadFileArgs): Promise<Error> {
    try {
      await executeReadFile(ctx, args);
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      return err as Error;
    }
    throw new Error(`expected read_file(${JSON.stringify(args)}) to reject`);
  }

  function numbered(from: number, count: number): string {
    return Array.from({ length: count }, (_, i) => `${from + i}\tline ${from + i}`).join("\n");
  }

  function fileOfLines(count: number): string {
    return `${Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
  }

  describe("output", () => {
    test("numbers each line, tab-separated", async () => {
      await write("a.txt", "alpha\nbeta");
      expect(await executeReadFile(ctx, { path: "a.txt" })).toBe("1\talpha\n2\tbeta");
    });

    test("a trailing newline does not add a phantom line", async () => {
      await write("a.txt", "a\nb\n");
      expect(await executeReadFile(ctx, { path: "a.txt" })).toBe("1\ta\n2\tb");
    });

    test("only one trailing newline is stripped; a final blank line survives", async () => {
      await write("a.txt", "a\n\n");
      expect(await executeReadFile(ctx, { path: "a.txt" })).toBe("1\ta\n2\t");
    });

    test("CRLF files read like LF files, with no stray \\r", async () => {
      await write("a.txt", "a\r\nb\r\n");
      const out = await executeReadFile(ctx, { path: "a.txt" });
      expect(out).toBe("1\ta\n2\tb");
      expect(out).not.toContain("\r");
    });

    test("a UTF-8 BOM is stripped from line 1", async () => {
      await write("a.txt", "\uFEFFhello\n");
      expect(await executeReadFile(ctx, { path: "a.txt" })).toBe("1\thello");
    });

    test("a 0-byte file returns [empty file]", async () => {
      await write("a.txt", "");
      expect(await executeReadFile(ctx, { path: "a.txt" })).toBe("[empty file]");
    });

    test("a file holding only a newline is one blank line, not empty", async () => {
      await write("a.txt", "\n");
      expect(await executeReadFile(ctx, { path: "a.txt" })).toBe("1\t");
    });

    test("reads nested paths relative to the root", async () => {
      await write("src/index.ts", "export {};\n");
      expect(await executeReadFile(ctx, { path: "src/index.ts" })).toBe("1\texport {};");
    });
  });

  describe("offset and limit", () => {
    test("returns the requested window with real line numbers", async () => {
      await write("a.txt", fileOfLines(10));
      const out = await executeReadFile(ctx, {
        path: "a.txt",
        offset: 4,
        limit: 3,
      });
      expect(out.startsWith(numbered(4, 3))).toBe(true);
    });

    test("a window reaching exactly the last line has no truncation notice", async () => {
      await write("a.txt", fileOfLines(10));
      expect(await executeReadFile(ctx, { path: "a.txt", offset: 8, limit: 3 })).toBe(
        numbered(8, 3),
      );
    });

    test("a limit past the end is clamped, with no notice", async () => {
      await write("a.txt", fileOfLines(3));
      expect(await executeReadFile(ctx, { path: "a.txt", limit: 50 })).toBe(numbered(1, 3));
    });

    test("offset equal to the last line returns just that line", async () => {
      await write("a.txt", fileOfLines(3));
      expect(await executeReadFile(ctx, { path: "a.txt", offset: 3 })).toBe(numbered(3, 1));
    });

    test("offset past the end rejects and states the valid range", async () => {
      await write("a.txt", fileOfLines(3));
      const err = await rejection({ path: "a.txt", offset: 4 });
      expect(err).toBeInstanceOf(ReadFileError);
      expect(err.message).toContain("offset 4");
      expect(err.message).toContain("from 1 to 3");
    });
  });

  describe("truncation", () => {
    test("stops at DEFAULT_LIMIT and gives the next offset", async () => {
      await write("a.txt", fileOfLines(2500));
      const out = await executeReadFile(ctx, { path: "a.txt" });
      const lines = out.split("\n");
      expect(lines).toHaveLength(2001);
      expect(lines[1999]).toBe("2000\tline 2000");
      expect(lines[2000]).toBe(
        "[truncated: showing lines 1-2000 of 2500; use offset=2001 to continue]",
      );
    });

    test("a model-chosen limit also triggers the notice", async () => {
      await write("a.txt", fileOfLines(10));
      const out = await executeReadFile(ctx, {
        path: "a.txt",
        offset: 2,
        limit: 3,
      });
      expect(out).toBe(
        `${numbered(2, 3)}\n[truncated: showing lines 2-4 of 10; use offset=5 to continue]`,
      );
    });

    test("following the notice's offset reads the rest without a notice", async () => {
      await write("a.txt", fileOfLines(2500));
      expect(await executeReadFile(ctx, { path: "a.txt", offset: 2001 })).toBe(numbered(2001, 500));
    });
  });

  describe("rejections", () => {
    test("missing file rejects with ReadFileError, keeping ENOENT as the cause", async () => {
      const err = await rejection({ path: "nope.txt" });
      expect(err).toBeInstanceOf(ReadFileError);
      expect(err.message).toBe("read_file: file not found: nope.txt");
      expect((err.cause as NodeJS.ErrnoException).code).toBe("ENOENT");
    });

    test("a directory rejects with ReadFileError", async () => {
      const err = await rejection({ path: "src" });
      expect(err).toBeInstanceOf(ReadFileError);
      expect(err.message).toBe("read_file: src is not a file; use glob to list files");
    });

    test.skipIf(isRoot)("an unreadable file is permission denied", async () => {
      await write("locked.txt", "secret\n");
      await chmod(path.join(root, "locked.txt"), 0o000);
      const err = await rejection({ path: "locked.txt" });
      expect(err).toBeInstanceOf(ReadFileError);
      expect(err.message).toBe("read_file: permission denied: locked.txt");
      expect((err.cause as NodeJS.ErrnoException).code).toBe("EACCES");
      expect(
        ctx.reads.check(
          path.join(root, "locked.txt"),
          await Bun.file(path.join(root, "locked.txt")).stat(),
        ),
      ).toBe("unread");
    });

    test("a NUL byte in the first chunk marks the file as binary", async () => {
      await write("a.bin", new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
      const err = await rejection({ path: "a.bin" });
      expect(err).toBeInstanceOf(ReadFileError);
      expect(err.message).toContain("binary");
    });

    test("a file over MAX_FILE_BYTES rejects before it is read", async () => {
      // Sparse file: truncate() sets the size without writing 10 MiB to disk.
      // It reads back as all NULs, so this also proves the size check runs before the binary sniff.
      await write("big.log", "");
      await truncate(path.join(root, "big.log"), 10 * 1024 * 1024 + 1);
      const err = await rejection({ path: "big.log" });
      expect(err).toBeInstanceOf(ReadFileError);
      expect(err.message).toContain("MiB limit");
    });

    test("a path outside the root rejects with WorkspaceError and never reads it", async () => {
      await mkdir(path.join(tmp, "outside"));
      await Bun.write(path.join(tmp, "outside", "secret.txt"), "secret\n");
      const err = await rejection({ path: "../outside/secret.txt" });
      expect(err).toBeInstanceOf(WorkspaceError);
      expect(err.message).not.toContain("secret\n");
    });

    test("messages never contain the absolute path", async () => {
      const errs = [await rejection({ path: "nope.txt" }), await rejection({ path: "src" })];
      for (const err of errs) expect(err.message).not.toContain(root);
    });
  });

  describe("read tracking", () => {
    async function stampOf(rel: string) {
      return Bun.file(path.join(root, rel)).stat();
    }

    test("a full read records the file as current", async () => {
      await write("a.txt", "one\ntwo\n");
      await executeReadFile(ctx, { path: "a.txt" });
      expect(ctx.reads.check(path.join(root, "a.txt"), await stampOf("a.txt"))).toBe("current");
    });

    test("a partial read counts as a read", async () => {
      await write("a.txt", "one\ntwo\nthree\n");
      await executeReadFile(ctx, { path: "a.txt", offset: 2, limit: 1 });
      expect(ctx.reads.check(path.join(root, "a.txt"), await stampOf("a.txt"))).toBe("current");
    });

    test("an empty file read is recorded", async () => {
      await write("a.txt", "");
      await executeReadFile(ctx, { path: "a.txt" });
      expect(ctx.reads.check(path.join(root, "a.txt"), await stampOf("a.txt"))).toBe("current");
    });

    test("a read through a symlink records the real path", async () => {
      await write("real.txt", "x\n");
      await symlink("real.txt", path.join(root, "link.txt"));
      await executeReadFile(ctx, { path: "link.txt" });
      expect(ctx.reads.check(path.join(root, "real.txt"), await stampOf("real.txt"))).toBe(
        "current",
      );
    });

    test("failed reads record nothing", async () => {
      await write("a.bin", new Uint8Array([0x41, 0x00, 0x42]));
      await write("a.txt", "one\n");
      await rejection({ path: "a.bin" });
      await rejection({ path: "a.txt", offset: 5 });
      await rejection({ path: "missing.txt" });
      expect(ctx.reads.check(path.join(root, "a.bin"), await stampOf("a.bin"))).toBe("unread");
      expect(ctx.reads.check(path.join(root, "a.txt"), await stampOf("a.txt"))).toBe("unread");
      expect(ctx.reads.check(path.join(root, "missing.txt"), { mtimeMs: 0, size: 0 })).toBe(
        "unread",
      );
    });
  });
});
