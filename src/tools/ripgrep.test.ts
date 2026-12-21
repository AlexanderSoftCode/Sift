import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ToolError } from "./errors";
import { RipgrepNotFoundError, type RipgrepResult, resolveRipgrep, runRipgrep } from "./ripgrep";

// Fixture layout, rebuilt per test:
//   <tmp>/repo/              source checkout (only when makeCheckout() is called)
//     scripts/fetch-rg.ts
//     vendor/<platform>-<arch>/rg   (only when makeVendorRg() is called)
//   <tmp>/install/bin/       release layout
//     sift                   execPath passed in; never executed
//     rg                     (only when makeSiblingRg() is called)
const target = `${process.platform}-${process.arch}`;
let tmp: string;
let repo: string;
let execPath: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "sift-rg-"));
  repo = path.join(tmp, "repo");
  await mkdir(repo);
  await mkdir(path.join(tmp, "install", "bin"), { recursive: true });
  execPath = path.join(tmp, "install", "bin", "sift");
  await writeFile(execPath, "");
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function makeCheckout(): Promise<void> {
  await mkdir(path.join(repo, "scripts"));
  await writeFile(path.join(repo, "scripts", "fetch-rg.ts"), "");
}

async function makeVendorRg(): Promise<string> {
  const dir = path.join(repo, "vendor", target);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "rg"), "");
  return path.join(dir, "rg");
}

async function makeSiblingRg(): Promise<string> {
  const rg = path.join(tmp, "install", "bin", "rg");
  await writeFile(rg, "");
  return rg;
}

function notFound(): RipgrepNotFoundError {
  try {
    resolveRipgrep(repo, execPath);
  } catch (err) {
    if (err instanceof RipgrepNotFoundError) return err;
    throw err;
  }
  throw new Error("expected resolveRipgrep to throw");
}

describe("source checkout", () => {
  test("returns the vendored binary for the host target", async () => {
    await makeCheckout();
    const rg = await makeVendorRg();
    expect(resolveRipgrep(repo, execPath)).toBe(rg);
  });

  test("prefers vendor over an rg next to execPath", async () => {
    await makeCheckout();
    const rg = await makeVendorRg();
    await makeSiblingRg();
    expect(resolveRipgrep(repo, execPath)).toBe(rg);
  });

  test("missing vendor binary throws with the fetch hint, not the sibling rg", async () => {
    await makeCheckout();
    await makeSiblingRg();
    expect(notFound().message).toContain("fetch-rg");
  });
});

describe("installed release", () => {
  test("returns the rg next to execPath", async () => {
    const rg = await makeSiblingRg();
    expect(resolveRipgrep(repo, execPath)).toBe(rg);
  });

  test("ignores a vendor directory when there is no fetch script", async () => {
    await makeVendorRg();
    expect(notFound().message).toContain("reinstall");
  });

  test("missing sibling binary throws with the reinstall hint", () => {
    const err = notFound();
    expect(err.message).toContain("reinstall");
    expect(err.message).not.toContain("fetch-rg");
  });
});

test("not-found error is not a ToolError, so it can never reach the model", () => {
  const err = notFound();
  expect(err).toBeInstanceOf(RipgrepNotFoundError);
  expect(err).not.toBeInstanceOf(ToolError);
  expect(err.name).toBe("RipgrepNotFoundError");
});

describe("runRipgrep", () => {
  const rg = resolveRipgrep();
  let ws: string;

  beforeEach(async () => {
    ws = path.join(tmp, "ws");
    await mkdir(ws);
  });

  async function put(rel: string, content = ""): Promise<void> {
    await mkdir(path.dirname(path.join(ws, rel)), { recursive: true });
    await writeFile(path.join(ws, rel), content);
  }

  function files(result: RipgrepResult): string[] {
    if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
    return result.stdout.split("\0").filter(Boolean).sort();
  }

  test("ok returns stdout with paths relative to cwd", async () => {
    await put("a.ts");
    await put("src/b.ts");
    const result = await runRipgrep(rg, ["--files", "--null"], ws);
    expect(files(result)).toEqual(["a.ts", "src/b.ts"]);
  });

  test("exit 1 is no_matches with no payload", async () => {
    await put("a.ts");
    const result = await runRipgrep(rg, ["--files", "--glob", "*.nope"], ws);
    expect(result).toEqual({ kind: "no_matches" });
  });

  test("exit 2 is error carrying rg's stderr", async () => {
    await put("a.ts");
    const result = await runRipgrep(rg, ["--files", "--glob", "{a"], ws);
    expect(result).toMatchObject({
      kind: "error",
      stderr: expect.stringContaining("unclosed") as string,
    });
  });

  test("output larger than the pipe buffer does not deadlock", async () => {
    await put("big.txt", "x\n".repeat(100_000));
    const result = await runRipgrep(rg, ["x"], ws);
    if (result.kind !== "ok") throw new Error(`Expected ripgrep success, got ${result.kind}`);
    expect(result.stdout.length).toBeGreaterThan(64 * 1024);
  });

  test("a process still running at the timeout is killed and reported as timeout", async () => {
    const fake = path.join(tmp, "slow-rg");
    await writeFile(fake, "#!/bin/sh\nexec sleep 10\n");
    await chmod(fake, 0o755);
    const started = performance.now();
    const result = await runRipgrep(fake, [], ws, 50);
    expect(result).toEqual({ kind: "timeout" });
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("aborting the signal kills a running process and rejects instead of returning timeout", async () => {
    const ready = path.join(tmp, "ready");
    const fake = path.join(tmp, "slow-rg");
    await writeFile(fake, `#!/bin/sh\necho ok > ${ready}\nexec sleep 30\n`);
    await chmod(fake, 0o755);

    const ac = new AbortController();
    const started = performance.now();
    const pending = runRipgrep(fake, [], ws, 10_000, ac.signal);

    while (!(await Bun.file(ready).exists())) {
      await Bun.sleep(10);
    }
    ac.abort(new Error("user cancelled"));

    await expect(pending).rejects.toThrow("user cancelled");
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("an already-aborted signal rejects without spawning the binary", async () => {
    const marker = path.join(tmp, "spawned");
    const fake = path.join(tmp, "marker-rg");
    await writeFile(fake, `#!/bin/sh\necho yes > ${marker}\n`);
    await chmod(fake, 0o755);

    const ac = new AbortController();
    ac.abort(new Error("already stopped"));

    await expect(runRipgrep(fake, [], ws, 10_000, ac.signal)).rejects.toThrow("already stopped");
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  describe("unreadable paths", () => {
    const asRoot = process.getuid?.() === 0;
    let locked: string;

    beforeEach(async () => {
      locked = path.join(ws, "locked");
      await put("locked/b.ts");
      await chmod(locked, 0o000);
    });

    afterEach(async () => {
      await chmod(locked, 0o755);
    });

    test.skipIf(asRoot)("are skipped silently and the readable results are ok", async () => {
      await put("ok/a.ts");
      const result = await runRipgrep(rg, ["--files", "--null"], ws);
      expect(files(result)).toEqual(["ok/a.ts"]);
    });

    test.skipIf(asRoot)("leave no_matches when nothing readable matches", async () => {
      await put("ok/a.ts");
      const result = await runRipgrep(rg, ["--files", "--glob", "b.ts"], ws);
      expect(result).toEqual({ kind: "no_matches" });
    });

    test.skipIf(asRoot)("do not mask a real error such as a bad glob", async () => {
      const result = await runRipgrep(rg, ["--files", "--glob", "{a"], ws);
      expect(result).toMatchObject({
        kind: "error",
        stderr: expect.stringContaining("unclosed") as string,
      });
    });
  });

  describe("default args", () => {
    test("includes dotfiles but never .git", async () => {
      await put(".env");
      await put(".git/config");
      await put("a.ts");
      const result = await runRipgrep(rg, ["--files", "--null"], ws);
      expect(files(result)).toEqual([".env", "a.ts"]);
    });

    test("honors .gitignore outside a git repository", async () => {
      await put(".gitignore", "ignored/\n");
      await put("ignored/x.ts");
      await put("a.ts");
      const result = await runRipgrep(rg, ["--files", "--null"], ws);
      expect(files(result)).toEqual([".gitignore", "a.ts"]);
    });

    test("an ignore-everything .gitignore above a git workspace does not hide it", async () => {
      await writeFile(path.join(tmp, ".gitignore"), "*\n");
      await mkdir(path.join(ws, ".git"));
      await put("a.ts");
      const result = await runRipgrep(rg, ["--files", "--null"], ws);
      expect(files(result)).toEqual(["a.ts"]);
    });

    test("a .git file, as in worktrees and submodules, also marks the repo boundary", async () => {
      await writeFile(path.join(tmp, ".gitignore"), "*\n");
      await put(".git", "gitdir: /elsewhere\n");
      await put("a.ts");
      const result = await runRipgrep(rg, ["--files", "--null"], ws);
      expect(files(result)).toEqual(["a.ts"]);
    });

    test("searching a subdirectory of a git repo keeps the root .gitignore", async () => {
      await mkdir(path.join(ws, ".git"));
      await put(".gitignore", "sub/ignored/\n");
      await put("sub/b.ts");
      await put("sub/ignored/c.ts");
      const result = await runRipgrep(rg, ["--files", "--null"], path.join(ws, "sub"));
      expect(files(result)).toEqual(["b.ts"]);
    });

    test("searching a subdirectory outside a git repo keeps the root .gitignore", async () => {
      await put(".gitignore", "sub/ignored/\n");
      await put("sub/b.ts");
      await put("sub/ignored/c.ts");
      const result = await runRipgrep(rg, ["--files", "--null"], path.join(ws, "sub"));
      expect(files(result)).toEqual(["b.ts"]);
    });

    test("ignores RIPGREP_CONFIG_PATH", async () => {
      const config = path.join(tmp, "rgrc");
      await writeFile(config, "--glob=!*.ts\n");
      await put("a.ts");
      const previous = process.env.RIPGREP_CONFIG_PATH;
      process.env.RIPGREP_CONFIG_PATH = config;
      try {
        const result = await runRipgrep(rg, ["--files", "--null"], ws);
        expect(files(result)).toEqual(["a.ts"]);
      } finally {
        if (previous === undefined) delete process.env.RIPGREP_CONFIG_PATH;
        else process.env.RIPGREP_CONFIG_PATH = previous;
      }
    });
  });
});
