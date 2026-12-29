import { afterAll } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Call once at the top of a test file. Each call to the result makes a new directory, and all of
 * them are removed after the file's last test, so concurrent tests can each have their own.
 */
export function tempDirs(prefix: string): () => string {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    // realpath because os.tmpdir() is itself a symlink on macOS (/var -> /private/var)
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };
}
