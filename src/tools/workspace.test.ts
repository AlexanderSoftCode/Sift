import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Workspace, WorkspaceError } from "./workspace";

// Fixture layout, rebuilt per test:
//   <tmp>/work/            workspace root
//     src/index.ts
//     a.txt
//   <tmp>/work-evil/       sibling sharing the root's name as a prefix
//     secret.txt
//   <tmp>/outside/
//     secret.txt
let tmp: string;
let root: string;
let ws: Workspace;

beforeEach(async () => {
  // realpath because os.tmpdir() is itself a symlink on macOS (/var -> /private/var)
  tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-ws-")));
  root = path.join(tmp, "work");
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "src", "index.ts"), "");
  await writeFile(path.join(root, "a.txt"), "");
  await mkdir(path.join(tmp, "work-evil"));
  await writeFile(path.join(tmp, "work-evil", "secret.txt"), "");
  await mkdir(path.join(tmp, "outside"));
  await writeFile(path.join(tmp, "outside", "secret.txt"), "");
  ws = new Workspace(root);
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function rejection(input: string): Promise<WorkspaceError> {
  try {
    await ws.resolve(input);
  } catch (err) {
    // A raw ENOENT/ELOOP leaking out would fail here, not just a wrong message
    expect(err).toBeInstanceOf(WorkspaceError);
    return err as WorkspaceError;
  }
  throw new Error(`expected resolve(${JSON.stringify(input)}) to reject`);
}

describe("Workspace constructor", () => {
  test("stores the real root when given a symlinked root", async () => {
    const link = path.join(tmp, "link-to-work");
    await symlink(root, link);

    const linked = new Workspace(link);
    expect(linked.root).toBe(root);
    // If the root were kept as the link path, every realpath'd child would
    // fall outside it and this would throw
    expect(await linked.resolve("a.txt")).toEqual({
      abs: path.join(root, "a.txt"),
      rel: "a.txt",
    });
  });

  test("rejects a missing root, a file root, and a null byte", () => {
    expect(() => new Workspace(path.join(tmp, "nope"))).toThrow(WorkspaceError);
    expect(() => new Workspace(path.join(root, "a.txt"))).toThrow(
      WorkspaceError,
    );
    expect(() => new Workspace(`${root}\0`)).toThrow(WorkspaceError);
  });
});

describe("Workspace.resolve inside the root", () => {
  test("maps relative and absolute inputs to the same file", async () => {
    const expected = {
      abs: path.join(root, "src", "index.ts"),
      rel: "src/index.ts",
    };
    expect(await ws.resolve("src/index.ts")).toEqual(expected);
    expect(await ws.resolve("./src/../src/index.ts")).toEqual(expected);
    // An absolute input still yields a root-relative rel, so no host path reaches display or logs
    expect(await ws.resolve(expected.abs)).toEqual(expected);
  });

  test("empty input and '.' resolve to the root itself, with rel '.'", async () => {
    // path.relative(root, root) is "", which would print as a blank path
    expect(await ws.resolve("")).toEqual({ abs: root, rel: "." });
    expect(await ws.resolve(".")).toEqual({ abs: root, rel: "." });
  });

  test("resolves a not-yet-created file and nested missing directories (write_file)", async () => {
    expect(await ws.resolve("src/new.ts")).toEqual({
      abs: path.join(root, "src", "new.ts"),
      rel: "src/new.ts",
    });
    expect(await ws.resolve("x/y/z.ts")).toEqual({
      abs: path.join(root, "x", "y", "z.ts"),
      rel: "x/y/z.ts",
    });
  });

  test("returns the symlink target, not the link, for an inside-pointing link", async () => {
    await symlink(path.join(root, "src"), path.join(root, "src-link"));

    // Proves resolution goes through realpath rather than lexical joining, and
    // rel names the file actually changed, not the link the model typed
    expect(await ws.resolve("src-link/index.ts")).toEqual({
      abs: path.join(root, "src", "index.ts"),
      rel: "src/index.ts",
    });
    expect(await ws.resolve("src-link/new.ts")).toEqual({
      abs: path.join(root, "src", "new.ts"),
      rel: "src/new.ts",
    });
  });

  test("allows '..' that climbs out and back into the root", async () => {
    const back = path.join("..", "work", "a.txt");
    expect(await ws.resolve(back)).toEqual({
      abs: path.join(root, "a.txt"),
      rel: "a.txt",
    });
  });
});

describe("Workspace.resolve escape attempts", () => {
  test("rejects '..' traversal out of the root", async () => {
    await rejection("../outside/secret.txt");
    await rejection("src/../../outside/secret.txt");
  });

  test("rejects absolute paths outside the root", async () => {
    await rejection("/etc/passwd");
    await rejection(path.join(tmp, "outside", "secret.txt"));
  });

  test("rejects a sibling directory whose name starts with the root's name", async () => {
    // A bare startsWith(root) check accepts <tmp>/work-evil for root <tmp>/work
    await rejection("../work-evil/secret.txt");
    await rejection(path.join(tmp, "work-evil", "secret.txt"));
  });

  test("rejects a symlink into a prefix-sharing sibling", async () => {
    // Same prefix bug, but reached only after realpath, past the lexical check
    await symlink(path.join(tmp, "work-evil"), path.join(root, "evil"));
    await rejection("evil/secret.txt");
  });

  test("rejects an absolute symlink pointing outside", async () => {
    await symlink(
      path.join(tmp, "outside", "secret.txt"),
      path.join(root, "abs-link"),
    );
    await rejection("abs-link");
  });

  test("rejects a relative symlink climbing outside", async () => {
    await symlink("../outside/secret.txt", path.join(root, "rel-link"));
    await rejection("rel-link");
  });

  test("rejects a new file under a symlinked directory that points outside", async () => {
    // The file doesn't exist, so resolution walks up and must still realpath the link
    await symlink(path.join(tmp, "outside"), path.join(root, "out-dir"));
    await rejection("out-dir/new.txt");
    await rejection("out-dir/deep/new.txt");
  });

  test("rejects a dangling symlink whose target is outside", async () => {
    // realpath gives ENOENT here; a plain walk-up-on-ENOENT would accept it and
    // write_file would create <tmp>/outside/planted.txt
    await symlink(
      path.join(tmp, "outside", "planted.txt"),
      path.join(root, "planted"),
    );
    await rejection("planted");
  });

  test("rejects a path through a dangling symlinked directory", async () => {
    await symlink(
      path.join(tmp, "outside", "no-such-dir"),
      path.join(root, "gone"),
    );
    await rejection("gone/file.txt");
  });

  test("rejects a dangling symlink even when its target would be inside", async () => {
    // Policy: dangling links are refused outright rather than followed
    await symlink(path.join(root, "not-yet.txt"), path.join(root, "pending"));
    await rejection("pending");
  });

  test("lexical escapes are rejected the same way whether the target exists or not", async () => {
    // If the filesystem were touched first, the two errors would differ and
    // leak whether files outside the root exist
    const existing = await rejection("../outside/secret.txt");
    const missing = await rejection("../outside/missing.txt");
    expect(existing.message).toBe(
      "path escapes workspace: ../outside/secret.txt",
    );
    expect(missing.message).toBe(
      "path escapes workspace: ../outside/missing.txt",
    );
  });
});

describe("Workspace.resolve filesystem errors", () => {
  test("rejects a null byte in the input", async () => {
    await rejection("a.txt\0../../etc/passwd");
  });

  test("rejects treating a file as a directory (ENOTDIR)", async () => {
    const err = await rejection("a.txt/child");
    expect(err.message).toContain("ENOTDIR");
  });

  test("rejects a symlink loop (ELOOP)", async () => {
    await symlink(path.join(root, "loop-b"), path.join(root, "loop-a"));
    await symlink(path.join(root, "loop-a"), path.join(root, "loop-b"));
    const err = await rejection("loop-a");
    expect(err.message).toContain("ELOOP");
  });
});

describe("Workspace rooted at '/'", () => {
  test("still treats paths under it as inside", async () => {
    // With root "/", root + sep is "//" and a naive prefix check rejects everything
    const fsRoot = new Workspace("/");
    expect(fsRoot.root).toBe("/");
    expect((await fsRoot.resolve(tmp)).abs).toBe(tmp);
    expect(await fsRoot.resolve(path.join(tmp, "work", "new.txt"))).toEqual({
      abs: path.join(root, "new.txt"),
      rel: path.join(root, "new.txt").slice(1),
    });
  });
});
