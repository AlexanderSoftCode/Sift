import { describe, expect, test } from "bun:test";
import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { AUTH_FETCH_TIMEOUT_MS } from "./client";
import { tempDir } from "./fake_auth";
import { LOCK_POLL_MS, LOCK_TIMEOUT_MS, withFileLock } from "./lock";

function lockPath(): string {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, "auth.json.lock");
}

function holdInChild(file: string) {
  const script = `
    import { withFileLock } from ${JSON.stringify(path.join(import.meta.dir, "lock.ts"))};
    await withFileLock(${JSON.stringify(file)}, async () => {
      console.log("held");
      setInterval(() => {}, 60_000);
      await new Promise(() => {});
    });
  `;
  const child = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "inherit" });
  const ready = (async () => {
    const reader = child.stdout.getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    if (!new TextDecoder().decode(value).includes("held")) throw new Error("child did not lock");
  })();
  return { child, ready };
}

describe("withFileLock", () => {
  test("defaults", () => {
    expect([LOCK_TIMEOUT_MS, LOCK_POLL_MS]).toEqual([45_000, 100]);
    expect(LOCK_TIMEOUT_MS).toBeGreaterThan(AUTH_FETCH_TIMEOUT_MS + 10_000);
  });

  test("runs one holder at a time within a process", async () => {
    const file = lockPath();
    const order: string[] = [];
    const job = (name: string) =>
      withFileLock(
        file,
        async () => {
          order.push(`${name} in`);
          await Bun.sleep(30);
          order.push(`${name} out`);
          return name;
        },
        { pollMs: 5 },
      );
    expect(await Promise.all([job("a"), job("b")])).toEqual(["a", "b"]);
    expect(order).toEqual(["a in", "a out", "b in", "b out"]);
  });

  test("the lock file is 0600 and stays after release", async () => {
    const file = lockPath();
    await withFileLock(file, async () => {});
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a throwing holder releases the lock", async () => {
    const file = lockPath();
    await expect(withFileLock(file, async () => Promise.reject(new Error("x")))).rejects.toThrow(
      "x",
    );
    expect(await withFileLock(file, async () => "free", { timeoutMs: 50 })).toBe("free");
  });

  test("another process holding the lock times out, and its crash frees it", async () => {
    const file = lockPath();
    const { child, ready } = holdInChild(file);
    try {
      await ready;
      await expect(
        withFileLock(file, async () => "never", { timeoutMs: 300, pollMs: 20 }),
      ).rejects.toThrow(
        "timed out after 0.3 s waiting for another sift process to finish updating the ChatGPT sign-in",
      );
    } finally {
      child.kill(9);
      await child.exited;
    }
    expect(await withFileLock(file, async () => "mine", { timeoutMs: 1000, pollMs: 20 })).toBe(
      "mine",
    );
  });

  test("an abort while waiting rejects with the reason", async () => {
    const file = lockPath();
    const ctrl = new AbortController();
    let release!: () => void;
    const holder = withFileLock(file, () => new Promise<void>((r) => (release = r)));
    await Bun.sleep(10);
    const waiter = withFileLock(file, async () => "x", { pollMs: 5, signal: ctrl.signal });
    const reason = new Error("stop");
    ctrl.abort(reason);
    await expect(waiter).rejects.toBe(reason);
    release();
    await holder;
  });

  test("a symlinked lock path is refused", async () => {
    const file = lockPath();
    const { symlinkSync } = await import("node:fs");
    symlinkSync(path.join(path.dirname(file), "elsewhere"), file);
    await expect(withFileLock(file, async () => {})).rejects.toThrow();
  });
});
