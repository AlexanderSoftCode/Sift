import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync, statSync } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, rm, symlink, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { ToolCall, ToolDefinition } from "../provider/types";
import {
  applyReplacements,
  EditFileArgs,
  EditFileError,
  editFileTool,
  executeEditFile,
  findOccurrences,
} from "./edit_file";
import { executeReadFile } from "./read_file";
import { ReadTracker } from "./read_tracker";
import { createRegistry, type FileChange, type ToolContext } from "./registry";
import { Workspace, WorkspaceError } from "./workspace";
import { executeWriteFile } from "./write_file";

const BOM = "\uFEFF";
const isRoot = process.getuid?.() === 0;
const KEEP_BOM = new TextDecoder("utf-8", { ignoreBOM: true });

function sha256(data: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

function notFound(rel: string): string {
  return `edit_file: old_string not found in ${rel}; it must match exactly, including whitespace and indentation`;
}

describe("editFileTool definition", () => {
  test("satisfies canonical ToolDefinition envelope schema", () => {
    expect(() => ToolDefinition.parse(editFileTool.definition)).not.toThrow();
  });

  test("the advertised JSON schema comes from the same args schema dispatch validates", () => {
    const { $schema: _, ...schema } = z.toJSONSchema(EditFileArgs);
    expect(editFileTool.definition.function.parameters).toEqual(schema);
    expect(editFileTool.args).toBe(EditFileArgs);
  });

  test("the description steers away from sed and perl through bash", () => {
    expect(editFileTool.definition.function.description).toContain(
      "Use this instead of running 'sed' or 'perl' through bash.",
    );
  });
});

describe("EditFileArgs", () => {
  test("requires path, old_string and new_string", () => {
    expect(EditFileArgs.safeParse({ old_string: "a", new_string: "b" }).success).toBe(false);
    expect(EditFileArgs.safeParse({ path: "a.txt", new_string: "b" }).success).toBe(false);
    expect(EditFileArgs.safeParse({ path: "a.txt", old_string: "a" }).success).toBe(false);
  });

  test("rejects an empty path", () => {
    expect(EditFileArgs.safeParse({ path: "", old_string: "a", new_string: "b" }).success).toBe(
      false,
    );
  });

  test("rejects an empty old_string", () => {
    expect(EditFileArgs.safeParse({ path: "a.txt", old_string: "", new_string: "b" }).success).toBe(
      false,
    );
  });

  test("allows an empty new_string", () => {
    expect(EditFileArgs.safeParse({ path: "a.txt", old_string: "a", new_string: "" }).success).toBe(
      true,
    );
  });
});

describe("findOccurrences", () => {
  test("counts overlapping occurrences", () => {
    expect(findOccurrences("aaa", "aa")).toEqual([0, 1]);
  });

  test("returns every start in order", () => {
    expect(findOccurrences("x.x.x", "x")).toEqual([0, 2, 4]);
  });

  test("an absent needle has no occurrences", () => {
    expect(findOccurrences("abc", "z")).toEqual([]);
  });

  test("an empty needle has no occurrences", () => {
    expect(findOccurrences("abc", "")).toEqual([]);
  });
});

describe("applyReplacements", () => {
  test("an empty list returns the input", () => {
    expect(applyReplacements("a\r\nb\n", [])).toBe("a\r\nb\n");
  });

  test("several replacements in a mixed file each take their own start line's ending", () => {
    // LF view: "a\nb\nc\n"; a is on an LF line, b on a CRLF line, c after the CRLF.
    const out = applyReplacements("a\nb\r\nc\n", [
      { index: 0, length: 1, text: "1\n2" },
      { index: 2, length: 1, text: "3\n4" },
      { index: 4, length: 1, text: "C" },
    ]);
    expect(out).toBe("1\n2\n3\r\n4\r\nC\n");
  });

  test("a range covering the LF of a CRLF covers the whole CRLF", () => {
    expect(applyReplacements("a\r\nb\r\n", [{ index: 0, length: 2, text: "" }])).toBe("b\r\n");
  });

  test("a range starting at the LF of a CRLF starts at its CR", () => {
    expect(applyReplacements("a\r\nb\r\n", [{ index: 1, length: 2, text: "" }])).toBe("a\r\n");
  });

  test("replacement text is inserted literally", () => {
    expect(applyReplacements("v = X;", [{ index: 4, length: 1, text: "$&$$" }])).toBe("v = $&$$;");
  });
});

describe("executeEditFile", () => {
  let tmp: string;
  let root: string;
  let ctx: ToolContext;

  beforeEach(async () => {
    tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-edit-")));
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

  // Decodes without dropping a BOM, so assertions see the exact characters on disk.
  async function contentOf(rel: string): Promise<string> {
    return KEEP_BOM.decode(await Bun.file(abs(rel)).bytes());
  }

  async function read(rel: string, offset?: number, limit?: number): Promise<void> {
    await executeReadFile(ctx, { path: rel, offset, limit });
  }

  async function prepared(rel: string, content: string | Uint8Array): Promise<void> {
    await put(rel, content);
    await read(rel);
  }

  function edit(rel: string, oldString: string, newString: string): Promise<string> {
    return executeEditFile(ctx, { path: rel, old_string: oldString, new_string: newString });
  }

  async function rejection(rel: string, oldString: string, newString: string): Promise<Error> {
    try {
      await edit(rel, oldString, newString);
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      return err;
    }
    throw new Error(`expected edit_file(${rel}) to reject`);
  }

  // Asserts an EditFileError with exactly this message and that the file's bytes did not change.
  async function refused(
    rel: string,
    oldString: string,
    newString: string,
    message: string,
  ): Promise<void> {
    const before = await bytesOf(rel);
    const err = await rejection(rel, oldString, newString);
    expect(err).toBeInstanceOf(EditFileError);
    expect(err.message).toBe(message);
    expect(await bytesOf(rel)).toEqual(before);
  }

  async function bumpMtime(rel: string): Promise<void> {
    const later = new Date(Date.now() + 60_000);
    await utimes(abs(rel), later, later);
  }

  describe("order of checks", () => {
    test("identical strings are refused before the file is looked at", async () => {
      const err = await rejection("missing.txt", "x", "x");
      expect(err).toBeInstanceOf(EditFileError);
      expect(err.message).toBe(
        "edit_file: old_string and new_string are the same; nothing to change",
      );
    });

    test("strings that differ only in CRLF vs LF count as identical", async () => {
      await prepared("a.txt", "a\r\nb\r\n");
      await refused(
        "a.txt",
        "a\r\nb",
        "a\nb",
        "edit_file: old_string and new_string are the same; nothing to change",
      );
    });

    test("a missing file is refused and not created", async () => {
      const err = await rejection("missing.txt", "a", "b");
      expect(err).toBeInstanceOf(EditFileError);
      expect(err.message).toBe(
        "edit_file: missing.txt does not exist; use write_file to create it",
      );
      expect(await Bun.file(abs("missing.txt")).exists()).toBe(false);
    });

    test("a missing file in a missing directory creates nothing", async () => {
      await rejection("new/dir/a.txt", "a", "b");
      expect(() => statSync(abs("new"))).toThrow();
    });

    test("a directory is not a file", async () => {
      const err = await rejection("src", "a", "b");
      expect(err).toBeInstanceOf(EditFileError);
      expect(err.message).toBe("edit_file: src is not a file");
    });

    test("the workspace root is not a file", async () => {
      expect((await rejection(".", "a", "b")).message).toBe("edit_file: . is not a file");
    });

    test("a stale file gets the stale message even when old_string is absent", async () => {
      await prepared("a.txt", "one\n");
      await put("a.txt", "one two\n");
      await refused(
        "a.txt",
        "absent",
        "x",
        "edit_file: a.txt changed since it was last read; read it again before editing it",
      );
    });

    test("an unread file gets the unread message even when old_string is absent", async () => {
      await put("a.txt", "one\n");
      await refused(
        "a.txt",
        "absent",
        "x",
        "edit_file: a.txt has not been read; read it with read_file before editing it",
      );
    });
  });

  describe("read gate", () => {
    const UNREAD = "edit_file: a.txt has not been read; read it with read_file before editing it";
    const STALE =
      "edit_file: a.txt changed since it was last read; read it again before editing it";

    test("a file that was never read is refused and left unchanged", async () => {
      await put("a.txt", "one\n");
      await refused("a.txt", "one", "two", UNREAD);
    });

    test("after a read the edit applies", async () => {
      await prepared("a.txt", "one\n");
      expect(await edit("a.txt", "one", "two")).toBe("edited a.txt (line 1)");
      expect(await contentOf("a.txt")).toBe("two\n");
    });

    test("a partial read is enough", async () => {
      await put("a.txt", "one\ntwo\nthree\n");
      await read("a.txt", 3, 1);
      expect(await edit("a.txt", "one", "uno")).toBe("edited a.txt (line 1)");
      expect(await contentOf("a.txt")).toBe("uno\ntwo\nthree\n");
    });

    test("a change of size since the read is refused", async () => {
      await prepared("a.txt", "one\n");
      await put("a.txt", "one more\n");
      await refused("a.txt", "one", "two", STALE);
    });

    test("a change of mtime alone (same size) is refused", async () => {
      await prepared("a.txt", "one\n");
      await bumpMtime("a.txt");
      await refused("a.txt", "one", "two", STALE);
    });

    test("reading again after a change clears the refusal", async () => {
      await prepared("a.txt", "one\n");
      await put("a.txt", "one more\n");
      await read("a.txt");
      expect(await edit("a.txt", "more", "less")).toBe("edited a.txt (line 1)");
      expect(await contentOf("a.txt")).toBe("one less\n");
    });

    test("its own edit counts as a read, so a second edit applies", async () => {
      await prepared("a.txt", "one\ntwo\n");
      await edit("a.txt", "one", "uno");
      expect(await edit("a.txt", "two", "dos")).toBe("edited a.txt (line 2)");
      expect(await contentOf("a.txt")).toBe("uno\ndos\n");
    });

    test("a change after its own edit is refused", async () => {
      await prepared("a.txt", "one\n");
      await edit("a.txt", "one", "uno");
      await bumpMtime("a.txt");
      await refused("a.txt", "uno", "eins", STALE);
    });

    test("a write_file write counts as a read for edit_file", async () => {
      await executeWriteFile(ctx, { path: "a.txt", content: "one\n" });
      expect(await edit("a.txt", "one", "two")).toBe("edited a.txt (line 1)");
    });

    test("an edit counts as a read for write_file", async () => {
      await prepared("a.txt", "one\n");
      await edit("a.txt", "one", "two");
      expect(await executeWriteFile(ctx, { path: "a.txt", content: "three\n" })).toBe(
        "overwrote a.txt (1 lines)",
      );
    });

    test("a refused edit does not count as a read", async () => {
      await put("a.txt", "one\n");
      await refused("a.txt", "one", "two", UNREAD);
      await refused("a.txt", "one", "two", UNREAD);
    });

    test("a stale refusal does not refresh the read", async () => {
      await prepared("a.txt", "one\n");
      await bumpMtime("a.txt");
      await refused("a.txt", "one", "two", STALE);
      await refused("a.txt", "one", "two", STALE);
    });

    test("a not-found refusal keeps the read valid", async () => {
      await prepared("a.txt", "one\n");
      await rejection("a.txt", "absent", "x");
      expect(await edit("a.txt", "one", "two")).toBe("edited a.txt (line 1)");
    });

    test("different spellings of the same path share one read", async () => {
      await put("src/a.txt", "one\n");
      await read("./src/a.txt");
      expect(await edit("src/../src/a.txt", "one", "two")).toBe("edited src/a.txt (line 1)");
    });

    test("reading one file does not unlock another", async () => {
      await put("a.txt", "one\n");
      await prepared("b.txt", "one\n");
      await refused("a.txt", "one", "two", UNREAD);
    });
  });

  describe("matching", () => {
    test("a unique match is replaced and every other byte is kept", async () => {
      await prepared("a.txt", "alpha\nbeta\ngamma\n");
      await edit("a.txt", "beta", "BETA");
      expect(await contentOf("a.txt")).toBe("alpha\nBETA\ngamma\n");
    });

    test("a match in the middle of a line", async () => {
      await prepared("a.txt", "let total = a + b;\n");
      expect(await edit("a.txt", "a + b", "a - b")).toBe("edited a.txt (line 1)");
      expect(await contentOf("a.txt")).toBe("let total = a - b;\n");
    });

    test("a match spanning lines", async () => {
      await prepared("a.txt", "one\ntwo\nthree\nfour\n");
      expect(await edit("a.txt", "two\nthree", "2\n3\n3.5")).toBe("edited a.txt (line 2)");
      expect(await contentOf("a.txt")).toBe("one\n2\n3\n3.5\nfour\n");
    });

    test("a missing trailing space does not match", async () => {
      await prepared("a.txt", "x = 1 \n");
      await refused(
        "a.txt",
        "x = 1\n",
        "x = 2\n",
        `${notFound("a.txt")}; read it again with read_file. Closest lines:\n1\tx = 1 `,
      );
    });

    test("spaces do not match a tab", async () => {
      await prepared("a.txt", "if (x) {\n\treturn;\n}\n");
      await refused(
        "a.txt",
        "    return;",
        "    exit;",
        `${notFound("a.txt")}; read it again with read_file. Closest lines:\n2\t\treturn;`,
      );
    });

    test("a tab-indented old_string matches exactly", async () => {
      await prepared("a.txt", "if (x) {\n\treturn;\n}\n");
      await edit("a.txt", "\treturn;", "\texit;");
      expect(await contentOf("a.txt")).toBe("if (x) {\n\texit;\n}\n");
    });

    test("curly quotes are not normalized to straight quotes", async () => {
      await prepared("a.txt", "say \u201Chi\u201D\n");
      await refused(
        "a.txt",
        'say "hi"',
        "say bye",
        `${notFound("a.txt")}; read it again with read_file`,
      );
    });

    test("matching is case-sensitive", async () => {
      await prepared("a.txt", "Hello\n");
      await refused("a.txt", "hello", "bye", `${notFound("a.txt")}; read it again with read_file`);
    });

    test("several matches are refused with their line numbers", async () => {
      await prepared("a.txt", "x\ny\nx\nx\n");
      await refused(
        "a.txt",
        "x",
        "z",
        "edit_file: old_string matches 3 times in a.txt (lines 1, 3, 4); add surrounding lines to make it unique",
      );
    });

    test("overlapping matches count, and a line is listed once", async () => {
      await prepared("a.txt", "aaa\n");
      await refused(
        "a.txt",
        "aa",
        "b",
        "edit_file: old_string matches 2 times in a.txt (lines 1); add surrounding lines to make it unique",
      );
    });

    test("several matches on one line are listed once per line", async () => {
      await prepared("a.txt", "x x\nx\n");
      await refused(
        "a.txt",
        "x",
        "z",
        "edit_file: old_string matches 3 times in a.txt (lines 1, 2); add surrounding lines to make it unique",
      );
    });

    test("the listed lines stop at 10", async () => {
      await prepared("a.txt", "x\n".repeat(12));
      await refused(
        "a.txt",
        "x",
        "z",
        "edit_file: old_string matches 12 times in a.txt (lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, …); " +
          "add surrounding lines to make it unique",
      );
    });

    test("exactly 10 matching lines are listed without an ellipsis", async () => {
      await prepared("a.txt", "x\n".repeat(10));
      await refused(
        "a.txt",
        "x",
        "z",
        "edit_file: old_string matches 10 times in a.txt (lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10); " +
          "add surrounding lines to make it unique",
      );
    });

    test("adding context makes a repeated string unique", async () => {
      await prepared("a.txt", "x = 1\ny = 1\n");
      await edit("a.txt", "y = 1", "y = 2");
      expect(await contentOf("a.txt")).toBe("x = 1\ny = 2\n");
    });

    test("many matches are listed without slowing down", async () => {
      await prepared("a.txt", "x\n".repeat(200_000));
      await refused(
        "a.txt",
        "x",
        "z",
        "edit_file: old_string matches 200000 times in a.txt (lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, …); " +
          "add surrounding lines to make it unique",
      );
    });
  });

  describe("replacement is literal", () => {
    test("$ patterns in new_string are written as given", async () => {
      await prepared("a.txt", "v = X;\n");
      await edit("a.txt", "X", "$& $$ $` $' $1");
      expect(await contentOf("a.txt")).toBe("v = $& $$ $` $' $1;\n");
    });

    test("trailing whitespace in new_string is kept", async () => {
      await prepared("a.txt", "a\n");
      await edit("a.txt", "a", "a  \t");
      expect(await contentOf("a.txt")).toBe("a  \t\n");
    });

    test("a whitespace-only new_string replaces rather than deletes", async () => {
      await prepared("a.txt", "a\tb\n");
      await edit("a.txt", "\t", "  ");
      expect(await contentOf("a.txt")).toBe("a  b\n");
    });

    test("an empty new_string deletes exactly old_string and keeps the following newline", async () => {
      await prepared("a.txt", "keep\nDEL\nnext\n");
      expect(await edit("a.txt", "DEL", "")).toBe("edited a.txt (line 2)");
      expect(await contentOf("a.txt")).toBe("keep\n\nnext\n");
    });

    test("old_string with its newline deletes the whole line", async () => {
      await prepared("a.txt", "keep\nDEL\nnext\n");
      expect(await edit("a.txt", "DEL\n", "")).toBe("edited a.txt (line 2)");
      expect(await contentOf("a.txt")).toBe("keep\nnext\n");
    });

    test("deleting the last line without a final newline", async () => {
      await prepared("a.txt", "keep\nlast");
      await edit("a.txt", "\nlast", "");
      expect(await contentOf("a.txt")).toBe("keep");
    });
  });

  describe("line endings", () => {
    test("an LF old_string matches a CRLF file and new lines get CRLF", async () => {
      await prepared("a.txt", "a\r\nb\r\nc\r\n");
      await edit("a.txt", "b", "b1\nb2");
      expect(await contentOf("a.txt")).toBe("a\r\nb1\r\nb2\r\nc\r\n");
    });

    test("an LF old_string spanning lines matches a CRLF file", async () => {
      await prepared("a.txt", "a\r\nb\r\nc\r\n");
      await edit("a.txt", "a\nb", "z");
      expect(await contentOf("a.txt")).toBe("z\r\nc\r\n");
    });

    test("a CRLF old_string matches a CRLF file", async () => {
      await prepared("a.txt", "a\r\nb\r\nc\r\n");
      await edit("a.txt", "a\r\nb", "z");
      expect(await contentOf("a.txt")).toBe("z\r\nc\r\n");
    });

    test("CRLF in new_string is not doubled in a CRLF file", async () => {
      await prepared("a.txt", "a\r\nb\r\n");
      await edit("a.txt", "a", "x\r\ny");
      expect(await contentOf("a.txt")).toBe("x\r\ny\r\nb\r\n");
    });

    test("CRLF in new_string becomes LF in an LF file", async () => {
      await prepared("a.txt", "a\nb\n");
      await edit("a.txt", "a", "x\r\ny");
      expect(await contentOf("a.txt")).toBe("x\ny\nb\n");
    });

    test("in a mixed file, new lines on a CRLF line get CRLF and the rest is untouched", async () => {
      await prepared("a.txt", "l1\nc1\r\nl2\n");
      await edit("a.txt", "c1", "x\ny");
      expect(await contentOf("a.txt")).toBe("l1\nx\r\ny\r\nl2\n");
    });

    test("in a mixed file, new lines on an LF line get LF and the rest is untouched", async () => {
      await prepared("a.txt", "l1\nc1\r\nl2\n");
      await edit("a.txt", "l2", "p\nq");
      expect(await contentOf("a.txt")).toBe("l1\nc1\r\np\nq\n");
    });

    test("new lines take the ending of the line where the match starts, not where it ends", async () => {
      await prepared("a.txt", "l1\nc1\r\nl2\n");
      await edit("a.txt", "l1\nc1", "m\nn");
      expect(await contentOf("a.txt")).toBe("m\nn\r\nl2\n");
    });

    test("an unterminated last line takes the previous line's ending", async () => {
      await prepared("a.txt", "a\r\nb");
      await edit("a.txt", "b", "b\nc");
      expect(await contentOf("a.txt")).toBe("a\r\nb\r\nc");
    });

    test("a file with no line breaks gets LF", async () => {
      await prepared("a.txt", "abc");
      await edit("a.txt", "b", "1\n2");
      expect(await contentOf("a.txt")).toBe("a1\n2c");
    });

    test("a match ending at a CRLF's LF removes the whole CRLF", async () => {
      await prepared("a.txt", "a\r\nb\r\n");
      await edit("a.txt", "a\n", "");
      expect(await contentOf("a.txt")).toBe("b\r\n");
    });

    test("a match starting at a CRLF's LF removes the whole CRLF", async () => {
      await prepared("a.txt", "a\r\nb\r\n");
      await edit("a.txt", "\nb", "");
      expect(await contentOf("a.txt")).toBe("a\r\n");
    });

    test("a lone CR is matched as content", async () => {
      await prepared("a.txt", "x\ry\n");
      await edit("a.txt", "x\ry", "z");
      expect(await contentOf("a.txt")).toBe("z\n");
    });

    test("deleting between a lone CR and an LF joins them without adding a line", async () => {
      await prepared("a.txt", "x\rDEL\ny\n");
      await edit("a.txt", "DEL", "");
      expect(await contentOf("a.txt")).toBe("x\r\ny\n");
    });
  });

  describe("BOM and encoding", () => {
    test("a BOM is kept exactly once", async () => {
      await prepared("a.txt", `${BOM}a\nb\n`);
      await edit("a.txt", "b", "z");
      expect(await bytesOf("a.txt")).toEqual([0xef, 0xbb, 0xbf, 0x61, 0x0a, 0x7a, 0x0a]);
    });

    test("a match at the very start of a BOM file keeps the BOM", async () => {
      await prepared("a.txt", `${BOM}a\nb\n`);
      expect(await edit("a.txt", "a", "z")).toBe("edited a.txt (line 1)");
      expect(await contentOf("a.txt")).toBe(`${BOM}z\nb\n`);
    });

    test("a file without a BOM does not gain one", async () => {
      await prepared("a.txt", "a\n");
      await edit("a.txt", "a", "z");
      expect(await bytesOf("a.txt")).toEqual([0x7a, 0x0a]);
    });

    test("a second U+FEFF after the BOM is content and is kept", async () => {
      await prepared("a.txt", `${BOM}${BOM}a\n`);
      await edit("a.txt", "a", "b");
      expect(await contentOf("a.txt")).toBe(`${BOM}${BOM}b\n`);
    });

    test("BOM and CRLF are both kept", async () => {
      await prepared("a.txt", `${BOM}a\r\nb\r\n`);
      expect(await edit("a.txt", "b", "b\nc")).toBe("edited a.txt (line 2)");
      expect(await contentOf("a.txt")).toBe(`${BOM}a\r\nb\r\nc\r\n`);
    });

    test("a file that is not valid UTF-8 can be read but not edited", async () => {
      await prepared("a.txt", new Uint8Array([0x61, 0xff, 0x0a]));
      await refused(
        "a.txt",
        "a",
        "b",
        "edit_file: a.txt is not valid UTF-8; use bash to change it",
      );
    });

    test("a truncated multi-byte sequence counts as invalid", async () => {
      await prepared("a.txt", new Uint8Array([0x61, 0xe4, 0xb8]));
      await refused(
        "a.txt",
        "a",
        "b",
        "edit_file: a.txt is not valid UTF-8; use bash to change it",
      );
    });

    test("non-ASCII text is matched and written as UTF-8", async () => {
      await prepared("a.txt", "中文\n");
      await edit("a.txt", "中", "英");
      expect(await contentOf("a.txt")).toBe("英文\n");
    });
  });

  describe("reported change", () => {
    test.each([
      ["CRLF", "a\r\nb\r\n", "a", "x\ny", "x\r\ny\r\nb\r\n"],
      ["mixed endings", "a\r\nb\nc", "b", "x", "a\r\nx\nc"],
      ["BOM", `${BOM}a\n`, "a", "x", `${BOM}x\n`],
      ["doubled BOM", `${BOM}${BOM}a\r\n`, "a", "x", `${BOM}${BOM}x\r\n`],
      ["no final newline", "a\nb", "b", "", "a\n"],
      ["lone surrogate", "a\n", "a", "\uD800", "\uFFFD\n"],
    ])("text and hashes match the disk: %s", async (_, before, old_string, new_string, after) => {
      const changes: FileChange[] = [];
      await prepared("a.txt", before);
      await executeEditFile(
        { ...ctx, onFileChange: (c) => changes.push(c) },
        { path: "a.txt", old_string, new_string },
      );
      expect(changes).toMatchObject([
        { before, after, beforeHash: sha256(before), afterHash: sha256(after) },
      ]);
      expect(sha256(await Bun.file(abs("a.txt")).bytes())).toBe(sha256(after));
    });
  });

  describe("writes in place", () => {
    test("a hard link keeps pointing at the same content", async () => {
      await prepared("a.txt", "old\n");
      await link(abs("a.txt"), abs("b.txt"));
      await edit("a.txt", "old", "new");
      expect(statSync(abs("a.txt")).nlink).toBe(2);
      expect(await contentOf("b.txt")).toBe("new\n");
    });

    test("the file mode is kept", async () => {
      await put("a.sh", "echo old\n");
      await chmod(abs("a.sh"), 0o750);
      await read("a.sh");
      await edit("a.sh", "old", "new");
      expect(statSync(abs("a.sh")).mode & 0o777).toBe(0o750);
    });

    test("an edit through a symlink updates the target and keeps the link", async () => {
      await put("real.txt", "old\n");
      await symlink("real.txt", abs("link.txt"));
      await read("link.txt");
      await edit("link.txt", "old", "new");
      expect(await contentOf("real.txt")).toBe("new\n");
      expect((await lstat(abs("link.txt"))).isSymbolicLink()).toBe(true);
    });

    test.skipIf(isRoot)("a read-only file is permission denied and left unchanged", async () => {
      await put("ro.txt", "keep\n");
      await chmod(abs("ro.txt"), 0o444);
      await read("ro.txt");
      await refused("ro.txt", "keep", "x", "edit_file: permission denied: ro.txt");
    });

    test.skipIf(isRoot)("a file made unreadable after its read is permission denied", async () => {
      await put("locked.txt", "keep\n");
      await read("locked.txt");
      await chmod(abs("locked.txt"), 0o000);
      const err = await rejection("locked.txt", "keep", "x");
      expect(err).toBeInstanceOf(EditFileError);
      expect(err.message).toBe("edit_file: permission denied: locked.txt");
      await chmod(abs("locked.txt"), 0o644);
      expect(await contentOf("locked.txt")).toBe("keep\n");
    });
  });

  describe("workspace confinement", () => {
    test("a path outside the root is a WorkspaceError", async () => {
      await Bun.write(path.join(tmp, "outside.txt"), "a\n");
      expect(await rejection("../outside.txt", "a", "b")).toBeInstanceOf(WorkspaceError);
      expect(await Bun.file(path.join(tmp, "outside.txt")).text()).toBe("a\n");
    });

    test("a symlink pointing outside the root is a WorkspaceError and the target is untouched", async () => {
      await Bun.write(path.join(tmp, "secret.txt"), "secret\n");
      await symlink(path.join(tmp, "secret.txt"), abs("link.txt"));
      expect(await rejection("link.txt", "secret", "x")).toBeInstanceOf(WorkspaceError);
      expect(await Bun.file(path.join(tmp, "secret.txt")).text()).toBe("secret\n");
    });

    test("a dangling symlink is a WorkspaceError and creates nothing", async () => {
      await symlink("nowhere.txt", abs("dangling.txt"));
      expect(await rejection("dangling.txt", "a", "b")).toBeInstanceOf(WorkspaceError);
      expect(await Bun.file(abs("nowhere.txt")).exists()).toBe(false);
    });

    test("messages never contain the absolute path", async () => {
      await put("a.txt", "x\nx\n");
      const errs = [
        await rejection("a.txt", "x", "y"),
        await rejection("missing.txt", "x", "y"),
        await rejection("src", "x", "y"),
      ];
      await read("a.txt");
      errs.push(await rejection("a.txt", "x", "y"), await rejection("a.txt", "absent", "y"));
      for (const err of errs) expect(err.message).not.toContain(root);
    });
  });

  describe("success line", () => {
    test("names the line where the replacement starts", async () => {
      await prepared("a.txt", "a\nb\nc\n");
      expect(await edit("a.txt", "c", "z")).toBe("edited a.txt (line 3)");
    });

    test("counts LF-view lines in a CRLF file", async () => {
      await prepared("a.txt", "a\r\nb\r\nc\r\n");
      expect(await edit("a.txt", "c", "z")).toBe("edited a.txt (line 3)");
    });

    test("a multi-line match is named by its first line", async () => {
      await prepared("a.txt", "a\nb\nc\nd\n");
      expect(await edit("a.txt", "b\nc", "z")).toBe("edited a.txt (line 2)");
    });

    test("a match starting at a newline is named by the line that newline ends", async () => {
      await prepared("a.txt", "a\nb\nc\n");
      expect(await edit("a.txt", "\nc", "")).toBe("edited a.txt (line 2)");
    });

    test("the path is relative to the root", async () => {
      await prepared("src/a.txt", "a\n");
      expect(await edit("src/a.txt", "a", "b")).toBe("edited src/a.txt (line 1)");
    });
  });

  describe("not-found hints", () => {
    test("old_string carrying read_file line-number prefixes", async () => {
      await prepared("a.txt", "alpha\nbeta\n");
      await refused(
        "a.txt",
        "1\talpha",
        "gamma",
        `${notFound("a.txt")}; remove the line-number prefixes read_file adds (like "12\\t")`,
      );
    });

    test("every line carrying a prefix, with a final newline", async () => {
      await prepared("a.txt", "alpha\nbeta\n");
      await refused(
        "a.txt",
        "1\talpha\n2\tbeta\n",
        "gamma\n",
        `${notFound("a.txt")}; remove the line-number prefixes read_file adds (like "12\\t")`,
      );
    });

    test("only some lines carrying a prefix is not the prefix hint", async () => {
      await prepared("a.txt", "alpha\nbeta\n");
      await refused(
        "a.txt",
        "1\talpha\nbeta",
        "gamma",
        `${notFound("a.txt")}; read it again with read_file. Closest lines:\n2\tbeta`,
      );
    });

    test("new_string already in the file suggests the edit was applied", async () => {
      await prepared("a.txt", "const answer = computeAnswer();\n");
      await refused(
        "a.txt",
        "const answer = 41;",
        "const answer = computeAnswer();",
        `${notFound("a.txt")}; new_string is already in the file, so this edit may already be applied`,
      );
    });

    test("a new_string of exactly 20 characters is enough for the applied hint", async () => {
      await prepared("a.txt", "abcdefghij0123456789\n");
      await refused(
        "a.txt",
        "zzz",
        "abcdefghij0123456789",
        `${notFound("a.txt")}; new_string is already in the file, so this edit may already be applied`,
      );
    });

    test("a new_string under 20 characters gets no applied hint", async () => {
      await prepared("a.txt", "abcdefghij012345678\n");
      await refused(
        "a.txt",
        "zzz",
        "abcdefghij012345678",
        `${notFound("a.txt")}; read it again with read_file`,
      );
    });

    test("surrounding whitespace does not count toward the 20 characters", async () => {
      await prepared("a.txt", "    short text    \n");
      await refused(
        "a.txt",
        "zzz",
        "    short text    ",
        `${notFound("a.txt")}; read it again with read_file`,
      );
    });

    test("a whitespace-only new_string gets no applied hint", async () => {
      await prepared("a.txt", `x${" ".repeat(24)}\n`);
      await refused(
        "a.txt",
        "zzz",
        " ".repeat(24),
        `${notFound("a.txt")}; read it again with read_file`,
      );
    });

    test("whitespace drift shows the closest lines in read_file numbering", async () => {
      await prepared("a.txt", "// head\nfunction f() {\n  return 1;\n}\n");
      await refused(
        "a.txt",
        "function f() {\n    return 1;\n}",
        "x",
        `${notFound("a.txt")}; read it again with read_file. Closest lines:\n` +
          "2\tfunction f() {\n3\t  return 1;\n4\t}",
      );
    });

    test("the closest lines stop at 12", async () => {
      const file = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
      await prepared("a.txt", `${file}\n`);
      const needle = Array.from({ length: 15 }, (_, i) => `line ${i + 1} `).join("\n");
      const shown = Array.from({ length: 12 }, (_, i) => `${i + 1}\tline ${i + 1}`).join("\n");
      await refused(
        "a.txt",
        needle,
        "x",
        `${notFound("a.txt")}; read it again with read_file. Closest lines:\n${shown}`,
      );
    });

    test("a long closest line is cut at 200 characters", async () => {
      const long = "a".repeat(250);
      await prepared("a.txt", `${long}\n`);
      await refused(
        "a.txt",
        `  ${long}`,
        "x",
        `${notFound("a.txt")}; read it again with read_file. Closest lines:\n1\t${"a".repeat(200)}…`,
      );
    });

    test("a line of exactly 200 characters is shown whole", async () => {
      const line = "b".repeat(200);
      await prepared("a.txt", `${line}\n`);
      await refused(
        "a.txt",
        ` ${line}`,
        "x",
        `${notFound("a.txt")}; read it again with read_file. Closest lines:\n1\t${line}`,
      );
    });

    test("half the lines agreeing is enough for a hint", async () => {
      await prepared("a.txt", "alpha one\nbeta two\n");
      await refused(
        "a.txt",
        "alpha  one\nzzz",
        "x",
        `${notFound("a.txt")}; read it again with read_file. Closest lines:\n1\talpha one`,
      );
    });

    test("fewer than half the lines agreeing gives no hint", async () => {
      await prepared("a.txt", "alpha one\nbeta two\n");
      await refused(
        "a.txt",
        "alpha  one\nyyy\nzzz",
        "x",
        `${notFound("a.txt")}; read it again with read_file`,
      );
    });

    test("lines without letters or digits do not vote", async () => {
      await prepared("a.txt", "}\n}\n");
      await refused("a.txt", "  }\n  }", "x", `${notFound("a.txt")}; read it again with read_file`);
    });

    test("hint lines from a CRLF file carry no CR", async () => {
      await prepared("a.txt", "alpha one\r\nbeta two\r\n");
      await refused(
        "a.txt",
        "alpha  one",
        "x",
        `${notFound("a.txt")}; read it again with read_file. Closest lines:\n1\talpha one`,
      );
    });

    test("hint line numbers skip a BOM", async () => {
      await prepared("a.txt", `${BOM}alpha one\nbeta two\n`);
      await refused(
        "a.txt",
        "beta  two",
        "x",
        `${notFound("a.txt")}; read it again with read_file. Closest lines:\n2\tbeta two`,
      );
    });

    test("the closest lines can start at line 1 when old_string adds lines before them", async () => {
      await prepared("a.txt", "alpha one\nbeta two\n");
      await refused(
        "a.txt",
        "zzz\nyyy\nalpha  one\nbeta  two",
        "x",
        `${notFound("a.txt")}; read it again with read_file. Closest lines:\n1\talpha one\n2\tbeta two`,
      );
    });

    test("nothing close gives only the re-read hint", async () => {
      await prepared("a.txt", "alpha\n");
      await refused("a.txt", "zzz", "x", `${notFound("a.txt")}; read it again with read_file`);
    });

    test("the prefix hint wins over the applied hint", async () => {
      await prepared("a.txt", "const answer = computeAnswer();\n");
      await refused(
        "a.txt",
        "1\tconst answer = 41;",
        "const answer = computeAnswer();",
        `${notFound("a.txt")}; remove the line-number prefixes read_file adds (like "12\\t")`,
      );
    });

    test("the applied hint comes with the closest lines", async () => {
      await prepared("a.txt", "const answer = computeAnswer();\n");
      await refused(
        "a.txt",
        "const  answer = computeAnswer();",
        "const answer = computeAnswer();",
        `${notFound("a.txt")}; new_string is already in the file, so this edit may already be applied. ` +
          "Closest lines:\n1\tconst answer = computeAnswer();",
      );
    });
  });

  describe("through the registry", () => {
    function call(args: unknown): ToolCall {
      return ToolCall.parse({
        id: "call_1",
        type: "function",
        function: { name: "edit_file", arguments: JSON.stringify(args) },
      });
    }

    const registry = createRegistry([editFileTool]);

    test("a refused edit comes back as a tool_error", async () => {
      await put("a.txt", "keep\n");
      const result = await registry.dispatch(
        ctx,
        call({ path: "a.txt", old_string: "keep", new_string: "x" }),
      );
      expect(result.error).toBe("tool_error");
      expect(result.content).toBe(
        "error: edit_file: a.txt has not been read; read it with read_file before editing it",
      );
    });

    test("an empty old_string is invalid_args", async () => {
      await prepared("a.txt", "keep\n");
      const result = await registry.dispatch(
        ctx,
        call({ path: "a.txt", old_string: "", new_string: "x" }),
      );
      expect(result.error).toBe("invalid_args");
      expect(await contentOf("a.txt")).toBe("keep\n");
    });

    test("an empty path is invalid_args", async () => {
      const result = await registry.dispatch(
        ctx,
        call({ path: "", old_string: "a", new_string: "b" }),
      );
      expect(result.error).toBe("invalid_args");
    });

    test("a successful edit returns the summary", async () => {
      await prepared("a.txt", "keep\n");
      const result = await registry.dispatch(
        ctx,
        call({ path: "a.txt", old_string: "keep", new_string: "x" }),
      );
      expect(result).toEqual({
        content: "edited a.txt (line 1)",
        change: {
          path: "a.txt",
          absPath: abs("a.txt"),
          kind: "edit",
          before: "keep\n",
          after: "x\n",
          beforeHash: sha256("keep\n"),
          afterHash: sha256("x\n"),
          startLine: 1,
        },
      });
    });
  });
});
