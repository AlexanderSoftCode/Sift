import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync, statSync } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, rm, symlink, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { ToolCall, ToolDefinition } from "../provider/types";
import { executeReadFile } from "./read_file";
import { ReadTracker } from "./read_tracker";
import { createRegistry, type FileChange, type ToolContext } from "./registry";
import { Workspace, WorkspaceError } from "./workspace";
import { executeWriteFile, WriteFileArgs, WriteFileError, writeFileTool } from "./write_file";

const BOM_BYTES = [0xef, 0xbb, 0xbf];
const BOM = "\uFEFF";
const isRoot = process.getuid?.() === 0;

function sha256(data: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

describe("writeFileTool definition", () => {
  test("satisfies canonical ToolDefinition envelope schema", () => {
    expect(() => ToolDefinition.parse(writeFileTool.definition)).not.toThrow();
  });

  test("the advertised JSON schema comes from the same args schema dispatch validates", () => {
    const { $schema: _, ...schema } = z.toJSONSchema(WriteFileArgs);
    expect(writeFileTool.definition.function.parameters).toEqual(schema);
    expect(writeFileTool.args).toBe(WriteFileArgs);
  });

  test("the description points targeted changes to edit_file", () => {
    expect(writeFileTool.definition.function.description).toContain(
      "Prefer edit_file for targeted changes to existing files.",
    );
  });
});

describe("WriteFileArgs", () => {
  test("requires both path and content", () => {
    expect(WriteFileArgs.safeParse({ path: "a.txt", content: "x" }).success).toBe(true);
    expect(WriteFileArgs.safeParse({ path: "a.txt" }).success).toBe(false);
    expect(WriteFileArgs.safeParse({ content: "x" }).success).toBe(false);
  });

  test("rejects an empty path", () => {
    expect(WriteFileArgs.safeParse({ path: "", content: "x" }).success).toBe(false);
  });

  test("allows empty content", () => {
    expect(WriteFileArgs.safeParse({ path: "a.txt", content: "" }).success).toBe(true);
  });
});

describe("executeWriteFile", () => {
  let tmp: string;
  let root: string;
  let ctx: ToolContext;

  beforeEach(async () => {
    tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-write-")));
    root = path.join(tmp, "work");
    await mkdir(path.join(root, "src"), { recursive: true });
    ctx = { ws: new Workspace(root), reads: new ReadTracker() };
  });

  afterEach(async () => {
    await chmod(root, 0o755).catch(() => {});
    await rm(tmp, { recursive: true, force: true });
  });

  function abs(rel: string): string {
    return path.join(root, rel);
  }

  async function put(rel: string, content: string | Uint8Array): Promise<void> {
    await Bun.write(abs(rel), content);
  }

  async function bytesOf(rel: string): Promise<number[]> {
    return [...(await Bun.file(abs(rel)).bytes())];
  }

  function bytes(text: string): number[] {
    return [...new TextEncoder().encode(text)];
  }

  async function read(rel: string): Promise<void> {
    await executeReadFile(ctx, { path: rel });
  }

  function write(rel: string, content: string): Promise<string> {
    return executeWriteFile(ctx, { path: rel, content });
  }

  async function rejection(rel: string, content: string): Promise<Error> {
    try {
      await write(rel, content);
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      return err;
    }
    throw new Error(`expected write_file(${rel}) to reject`);
  }

  // Moves mtime forward without touching content or size.
  async function bumpMtime(rel: string): Promise<void> {
    const later = new Date(Date.now() + 60_000);
    await utimes(abs(rel), later, later);
  }

  describe("creating files", () => {
    test("writes the exact content and reports created", async () => {
      expect(await write("a.txt", "one\ntwo\n")).toBe("created a.txt (2 lines)");
      expect(await Bun.file(abs("a.txt")).text()).toBe("one\ntwo\n");
    });

    test("needs no prior read", async () => {
      expect(await write("src/new.ts", "export {};\n")).toBe("created src/new.ts (1 lines)");
    });

    test("empty content creates an empty file with 0 lines", async () => {
      expect(await write("empty.txt", "")).toBe("created empty.txt (0 lines)");
      expect(await bytesOf("empty.txt")).toEqual([]);
    });

    test("line count matches read_file: a final newline adds no line, a lone newline is one line", async () => {
      expect(await write("a.txt", "a")).toBe("created a.txt (1 lines)");
      expect(await write("b.txt", "\n")).toBe("created b.txt (1 lines)");
      expect(await write("c.txt", "a\nb")).toBe("created c.txt (2 lines)");
      expect(await write("d.txt", "a\r\nb\r\n")).toBe("created d.txt (2 lines)");
    });

    test("a new file gets the content verbatim, including CRLF and a BOM", async () => {
      await write("a.txt", "\uFEFFa\r\nb\n");
      expect(await bytesOf("a.txt")).toEqual([...BOM_BYTES, ...bytes("a\r\nb\n")]);
    });

    test("non-ASCII content is written as UTF-8", async () => {
      await write("a.txt", "café ✓ 日本\n");
      expect(await bytesOf("a.txt")).toEqual(bytes("café ✓ 日本\n"));
    });

    test("missing parent directories are created and named in a note", async () => {
      const out = await write("src/a/b/c.ts", "x\n");
      expect(out).toBe("created src/a/b/c.ts (1 lines)\n[created directory src/a/b]");
      expect(await Bun.file(abs("src/a/b/c.ts")).text()).toBe("x\n");
    });

    test("a top-level missing directory is named relative to the root", async () => {
      expect(await write("lib/x.ts", "x\n")).toBe(
        "created lib/x.ts (1 lines)\n[created directory lib]",
      );
    });

    test("no note when the parent directory already exists", async () => {
      expect(await write("src/x.ts", "x\n")).toBe("created src/x.ts (1 lines)");
    });

    test("its own write counts as a read, so writing again overwrites", async () => {
      await write("a.txt", "one\n");
      expect(await write("a.txt", "two\n")).toBe("overwrote a.txt (1 lines)");
      expect(await Bun.file(abs("a.txt")).text()).toBe("two\n");
    });

    test("a file deleted after it was read is created again", async () => {
      await put("a.txt", "one\n");
      await read("a.txt");
      await rm(abs("a.txt"));
      expect(await write("a.txt", "two\n")).toBe("created a.txt (1 lines)");
    });
  });

  describe("overwrite gate", () => {
    test("an existing file that was never read is refused and left unchanged", async () => {
      await put("a.txt", "keep\n");
      const err = await rejection("a.txt", "clobber\n");
      expect(err).toBeInstanceOf(WriteFileError);
      expect(err.message).toBe(
        "write_file: a.txt exists but has not been read; read it with read_file before overwriting it",
      );
      expect(await Bun.file(abs("a.txt")).text()).toBe("keep\n");
    });

    test("an empty existing file still needs a read", async () => {
      await put("a.txt", "");
      expect(await rejection("a.txt", "x\n")).toBeInstanceOf(WriteFileError);
      expect(await bytesOf("a.txt")).toEqual([]);
    });

    test("after a read the file is overwritten", async () => {
      await put("a.txt", "old\n");
      await read("a.txt");
      expect(await write("a.txt", "new\nlines\n")).toBe("overwrote a.txt (2 lines)");
      expect(await Bun.file(abs("a.txt")).text()).toBe("new\nlines\n");
    });

    test("a partial read is enough", async () => {
      await put("a.txt", "1\n2\n3\n");
      await executeReadFile(ctx, { path: "a.txt", offset: 2, limit: 1 });
      expect(await write("a.txt", "x\n")).toBe("overwrote a.txt (1 lines)");
    });

    test("a change of size since the read is refused and left unchanged", async () => {
      await put("a.txt", "old\n");
      await read("a.txt");
      await put("a.txt", "changed elsewhere\n");
      const err = await rejection("a.txt", "mine\n");
      expect(err).toBeInstanceOf(WriteFileError);
      expect(err.message).toBe(
        "write_file: a.txt changed since it was last read; read it again before overwriting it",
      );
      expect(await Bun.file(abs("a.txt")).text()).toBe("changed elsewhere\n");
    });

    test("a change of mtime alone (same size) is refused", async () => {
      await put("a.txt", "old\n");
      await read("a.txt");
      await bumpMtime("a.txt");
      expect((await rejection("a.txt", "new\n")).message).toContain(
        "changed since it was last read",
      );
      expect(await Bun.file(abs("a.txt")).text()).toBe("old\n");
    });

    test("reading again after a change clears the refusal", async () => {
      await put("a.txt", "old\n");
      await read("a.txt");
      await bumpMtime("a.txt");
      await rejection("a.txt", "new\n");
      await read("a.txt");
      expect(await write("a.txt", "new\n")).toBe("overwrote a.txt (1 lines)");
    });

    test("a change after its own write is refused", async () => {
      await write("a.txt", "one\n");
      await bumpMtime("a.txt");
      expect((await rejection("a.txt", "two\n")).message).toContain(
        "changed since it was last read",
      );
    });

    test("a refused write does not count as a read", async () => {
      await put("a.txt", "keep\n");
      await rejection("a.txt", "x\n");
      expect(await rejection("a.txt", "x\n")).toBeInstanceOf(WriteFileError);
    });

    test("different spellings of the same path share one read", async () => {
      await put("src/a.txt", "old\n");
      await read("./src/../src/a.txt");
      expect(await write("src/a.txt", "new\n")).toBe("overwrote src/a.txt (1 lines)");
    });

    test("a read through a symlink allows a write through the real path", async () => {
      await put("real.txt", "old\n");
      await symlink("real.txt", abs("link.txt"));
      await read("link.txt");
      expect(await write("real.txt", "new\n")).toBe("overwrote real.txt (1 lines)");
    });

    test("a write through a symlink updates the target and keeps the link", async () => {
      await put("real.txt", "old\n");
      await symlink("real.txt", abs("link.txt"));
      await read("real.txt");
      expect(await write("link.txt", "new\n")).toBe("overwrote real.txt (1 lines)");
      expect((await lstat(abs("link.txt"))).isSymbolicLink()).toBe(true);
      expect(await Bun.file(abs("real.txt")).text()).toBe("new\n");
    });

    test("reading one file does not unlock another", async () => {
      await put("a.txt", "a\n");
      await put("b.txt", "b\n");
      await read("a.txt");
      expect(await rejection("b.txt", "x\n")).toBeInstanceOf(WriteFileError);
    });
  });

  describe("line endings and BOM of an existing file", () => {
    async function overwrite(existing: string | Uint8Array, content: string): Promise<number[]> {
      await put("f.txt", existing);
      await read("f.txt");
      await write("f.txt", content);
      return bytesOf("f.txt");
    }

    test("an all-CRLF file gets CRLF for LF content", async () => {
      expect(await overwrite("a\r\nb\r\n", "x\ny\nz\n")).toEqual(bytes("x\r\ny\r\nz\r\n"));
    });

    test("CRLF content into an all-CRLF file is not doubled", async () => {
      expect(await overwrite("a\r\nb\r\n", "x\r\ny\n")).toEqual(bytes("x\r\ny\r\n"));
    });

    test("an all-CRLF file without a final newline still counts as CRLF", async () => {
      expect(await overwrite("a\r\nb", "x\ny")).toEqual(bytes("x\r\ny"));
    });

    test("a lone CR in the content is kept", async () => {
      expect(await overwrite("a\r\n", "x\ry\n")).toEqual(bytes("x\ry\r\n"));
    });

    test("an LF file gets the content as given", async () => {
      expect(await overwrite("a\nb\n", "x\r\ny\n")).toEqual(bytes("x\r\ny\n"));
    });

    test("a mixed LF/CRLF file gets the content as given", async () => {
      expect(await overwrite("a\r\nb\n", "x\ny\n")).toEqual(bytes("x\ny\n"));
    });

    test("a file starting with a bare LF before CRLF lines is mixed", async () => {
      expect(await overwrite("\na\r\n", "x\n")).toEqual(bytes("x\n"));
    });

    test("a file with no line breaks gets the content as given", async () => {
      expect(await overwrite("abc", "x\ny\n")).toEqual(bytes("x\ny\n"));
    });

    test("an empty file gets the content as given", async () => {
      expect(await overwrite("", "x\ny\n")).toEqual(bytes("x\ny\n"));
    });

    test("a BOM file keeps exactly one BOM", async () => {
      const existing = new Uint8Array([...BOM_BYTES, ...bytes("a\n")]);
      expect(await overwrite(existing, "x\n")).toEqual([...BOM_BYTES, ...bytes("x\n")]);
    });

    test("content that already starts with a BOM is not given a second one", async () => {
      const existing = new Uint8Array([...BOM_BYTES, ...bytes("a\n")]);
      expect(await overwrite(existing, "\uFEFFx\n")).toEqual([...BOM_BYTES, ...bytes("x\n")]);
    });

    test("a file without a BOM does not gain one", async () => {
      expect(await overwrite("a\n", "x\n")).toEqual(bytes("x\n"));
    });

    test("BOM and CRLF are both kept", async () => {
      const existing = new Uint8Array([...BOM_BYTES, ...bytes("a\r\nb\r\n")]);
      expect(await overwrite(existing, "x\ny\n")).toEqual([...BOM_BYTES, ...bytes("x\r\ny\r\n")]);
    });

    test("a BOM-only file with CRLF content is not treated as CRLF", async () => {
      const existing = new Uint8Array(BOM_BYTES);
      expect(await overwrite(existing, "x\ny\n")).toEqual([...BOM_BYTES, ...bytes("x\ny\n")]);
    });

    test("the line count is of the content as given, not the converted bytes", async () => {
      await put("f.txt", "a\r\n");
      await read("f.txt");
      expect(await write("f.txt", "x\ny\n")).toBe("overwrote f.txt (2 lines)");
    });

    test("emptying a BOM file keeps the BOM and reports 0 lines", async () => {
      await put("f.txt", new Uint8Array([...BOM_BYTES, ...bytes("a\n")]));
      await read("f.txt");
      expect(await write("f.txt", "")).toBe("overwrote f.txt (0 lines)");
      expect(await bytesOf("f.txt")).toEqual(BOM_BYTES);
    });
  });

  describe("no-op writes", () => {
    test("identical content is skipped and the file is not touched", async () => {
      await put("a.txt", "same\n");
      const past = new Date("2020-01-01T00:00:00Z");
      await utimes(abs("a.txt"), past, past);
      await read("a.txt");
      expect(await write("a.txt", "same\n")).toBe("[no changes: a.txt already has this content]");
      expect(statSync(abs("a.txt")).mtimeMs).toBe(past.getTime());
    });

    test("content equal after CRLF and BOM conversion is a no-op", async () => {
      await put("a.txt", new Uint8Array([...BOM_BYTES, ...bytes("x\r\ny\r\n")]));
      await read("a.txt");
      expect(await write("a.txt", "x\ny\n")).toBe("[no changes: a.txt already has this content]");
    });

    test("a no-op still allows a later write", async () => {
      await put("a.txt", "same\n");
      await read("a.txt");
      await write("a.txt", "same\n");
      expect(await write("a.txt", "different\n")).toBe("overwrote a.txt (1 lines)");
    });

    test("the gate runs before the no-op check", async () => {
      await put("a.txt", "same\n");
      expect((await rejection("a.txt", "same\n")).message).toContain("has not been read");
    });

    test("CRLF content into an LF file is a real change, not a no-op", async () => {
      await put("a.txt", "x\n");
      await read("a.txt");
      expect(await write("a.txt", "x\r\n")).toBe("overwrote a.txt (1 lines)");
      expect(await bytesOf("a.txt")).toEqual(bytes("x\r\n"));
    });
  });

  describe("encoding", () => {
    test("a file that is not valid UTF-8 can be read but not overwritten", async () => {
      const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]);
      await put("latin1.txt", latin1);
      await read("latin1.txt");
      const err = await rejection("latin1.txt", "café\n");
      expect(err).toBeInstanceOf(WriteFileError);
      expect(err.message).toBe("write_file: latin1.txt is not valid UTF-8; use bash to change it");
      expect(await bytesOf("latin1.txt")).toEqual([...latin1]);
    });

    test("a truncated multi-byte sequence counts as invalid", async () => {
      const broken = new Uint8Array([0x61, 0xe2, 0x9c]);
      await put("a.txt", broken);
      await read("a.txt");
      expect((await rejection("a.txt", "x")).message).toContain("not valid UTF-8");
      expect(await bytesOf("a.txt")).toEqual([...broken]);
    });

    test("valid non-ASCII UTF-8 is overwritten normally", async () => {
      await put("a.txt", "日本語\n");
      await read("a.txt");
      expect(await write("a.txt", "中文\n")).toBe("overwrote a.txt (1 lines)");
    });
  });

  describe("reported change", () => {
    test.each([
      ["CRLF", "a\r\nb\r\n", "a\nc\n", "a\r\nc\r\n"],
      ["BOM", `${BOM}a\n`, "b\n", `${BOM}b\n`],
      ["CRLF to LF in a mixed file", "a\r\nb\n", "a\nb\n", "a\nb\n"],
      ["final newline removed", "a\n", "a", "a"],
      ["emptied", "a\n", "", ""],
      ["emptied, keeping the BOM", `${BOM}a\n`, "", BOM],
      ["empty before", "", "a", "a"],
      ["created", undefined, `${BOM}a\r\n`, `${BOM}a\r\n`],
      ["created empty", undefined, "", ""],
      ["lone surrogate", "a", "\uD800", "\uFFFD"],
    ])("text and hashes match the disk: %s", async (_, before, content, after) => {
      const changes: FileChange[] = [];
      if (before !== undefined) {
        await put("a.txt", before);
        await executeReadFile(ctx, { path: "a.txt" });
      }
      await executeWriteFile(
        { ...ctx, onFileChange: (c) => changes.push(c) },
        { path: "a.txt", content },
      );
      expect(changes).toMatchObject([{ before: before ?? "", after, afterHash: sha256(after) }]);
      expect(changes[0]?.beforeHash).toBe(before === undefined ? undefined : sha256(before));
      expect(sha256(await Bun.file(path.join(root, "a.txt")).bytes())).toBe(sha256(after));
    });
  });

  describe("writes in place", () => {
    test("a hard link keeps pointing at the same content", async () => {
      await put("a.txt", "old\n");
      await link(abs("a.txt"), abs("b.txt"));
      await read("a.txt");
      await write("a.txt", "new\n");
      expect(statSync(abs("a.txt")).nlink).toBe(2);
      expect(await Bun.file(abs("b.txt")).text()).toBe("new\n");
    });

    test("the file mode is kept", async () => {
      await put("a.sh", "echo old\n");
      await chmod(abs("a.sh"), 0o750);
      await read("a.sh");
      await write("a.sh", "echo new\n");
      expect(statSync(abs("a.sh")).mode & 0o777).toBe(0o750);
    });
  });

  describe("errors", () => {
    test("a directory is not a file", async () => {
      const err = await rejection("src", "x");
      expect(err).toBeInstanceOf(WriteFileError);
      expect(err.message).toBe("write_file: src is not a file");
    });

    test("the workspace root is not a file", async () => {
      expect((await rejection(".", "x")).message).toBe("write_file: . is not a file");
    });

    test("a path outside the root is a WorkspaceError and creates nothing", async () => {
      const err = await rejection("../outside.txt", "x");
      expect(err).toBeInstanceOf(WorkspaceError);
      expect(await Bun.file(path.join(tmp, "outside.txt")).exists()).toBe(false);
    });

    test("a symlink pointing outside the root is a WorkspaceError and the target is untouched", async () => {
      await Bun.write(path.join(tmp, "secret.txt"), "secret\n");
      await symlink(path.join(tmp, "secret.txt"), abs("link.txt"));
      expect(await rejection("link.txt", "x")).toBeInstanceOf(WorkspaceError);
      expect(await Bun.file(path.join(tmp, "secret.txt")).text()).toBe("secret\n");
    });

    test("a dangling symlink is a WorkspaceError and creates nothing", async () => {
      await symlink("nowhere.txt", abs("dangling.txt"));
      expect(await rejection("dangling.txt", "x")).toBeInstanceOf(WorkspaceError);
      expect(await Bun.file(abs("nowhere.txt")).exists()).toBe(false);
    });

    test("a parent that is a file is a WorkspaceError", async () => {
      await put("a.txt", "x\n");
      expect(await rejection("a.txt/b.txt", "x")).toBeInstanceOf(WorkspaceError);
      expect(await Bun.file(abs("a.txt")).text()).toBe("x\n");
    });

    test.skipIf(isRoot)("a read-only file is permission denied and left unchanged", async () => {
      await put("ro.txt", "keep\n");
      await chmod(abs("ro.txt"), 0o444);
      await read("ro.txt");
      const err = await rejection("ro.txt", "x\n");
      expect(err).toBeInstanceOf(WriteFileError);
      expect(err.message).toBe("write_file: permission denied: ro.txt");
      expect(await Bun.file(abs("ro.txt")).text()).toBe("keep\n");
    });

    test.skipIf(isRoot)("a file made unreadable after its read is permission denied", async () => {
      await put("locked.txt", "keep\n");
      await read("locked.txt");
      await chmod(abs("locked.txt"), 0o000);
      const err = await rejection("locked.txt", "x\n");
      expect(err).toBeInstanceOf(WriteFileError);
      expect(err.message).toBe("write_file: permission denied: locked.txt");
      await chmod(abs("locked.txt"), 0o644);
      expect(await Bun.file(abs("locked.txt")).text()).toBe("keep\n");
    });

    test.skipIf(isRoot)("a new file in a read-only directory is permission denied", async () => {
      await mkdir(abs("locked"));
      await chmod(abs("locked"), 0o555);
      try {
        const err = await rejection("locked/new.txt", "x\n");
        expect(err).toBeInstanceOf(WriteFileError);
        expect(err.message).toBe("write_file: permission denied: locked/new.txt");
      } finally {
        await chmod(abs("locked"), 0o755);
      }
    });

    test.skipIf(isRoot)(
      "a missing directory under a read-only directory is permission denied",
      async () => {
        await mkdir(abs("locked"));
        await chmod(abs("locked"), 0o555);
        try {
          const err = await rejection("locked/sub/new.txt", "x\n");
          expect(err).toBeInstanceOf(WriteFileError);
          expect(err.message).toBe("write_file: permission denied: locked/sub/new.txt");
        } finally {
          await chmod(abs("locked"), 0o755);
        }
        expect(() => statSync(abs("locked/sub"))).toThrow();
      },
    );

    test("messages never contain the absolute path", async () => {
      await put("a.txt", "x\n");
      const errs = [await rejection("a.txt", "y"), await rejection("src", "y")];
      for (const err of errs) expect(err.message).not.toContain(root);
    });
  });

  describe("through the registry", () => {
    function call(args: unknown): ToolCall {
      return ToolCall.parse({
        id: "call_1",
        type: "function",
        function: { name: "write_file", arguments: JSON.stringify(args) },
      });
    }

    const registry = createRegistry([writeFileTool]);

    test("a refused overwrite comes back as a tool_error", async () => {
      await put("a.txt", "keep\n");
      const result = await registry.dispatch(ctx, call({ path: "a.txt", content: "x" }));
      expect(result.error).toBe("tool_error");
      expect(result.content).toStartWith("error: write_file: a.txt exists but has not been read");
    });

    test("an empty path is invalid_args", async () => {
      const result = await registry.dispatch(ctx, call({ path: "", content: "x" }));
      expect(result.error).toBe("invalid_args");
    });

    test("a successful write returns the summary", async () => {
      const result = await registry.dispatch(ctx, call({ path: "a.txt", content: "x\n" }));
      expect(result).toEqual({
        content: "created a.txt (1 lines)",
        change: {
          path: "a.txt",
          absPath: abs("a.txt"),
          kind: "create",
          before: "",
          after: "x\n",
          afterHash: sha256("x\n"),
          startLine: 1,
        },
      });
    });
  });
});
