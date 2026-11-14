import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ToolError } from "./errors";
import { RipgrepNotFoundError, resolveRipgrep } from "./ripgrep";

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
