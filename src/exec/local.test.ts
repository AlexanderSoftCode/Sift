import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExecResult } from "./executor";
import { LocalExecutor, type LocalExecutorOptions } from "./local";

const DEC = new TextDecoder();
const FAST: LocalExecutorOptions = {
  killGraceMs: 100,
  drainTimeoutMs: 300,
  maxOutputBytes: 1024 * 1024,
};

let cwd: string;

beforeAll(async () => {
  cwd = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-exec-")));
});

afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
});

async function run(
  command: string,
  opts: {
    timeoutMs?: number;
    signal?: AbortSignal;
    env?: Record<string, string>;
    unsetEnv?: string[];
  } = {},
  options: LocalExecutorOptions = FAST,
): Promise<ExecResult> {
  return new LocalExecutor(options).run(command, {
    cwd,
    env: opts.env ?? {},
    unsetEnv: opts.unsetEnv ?? [],
    timeoutMs: opts.timeoutMs ?? 10_000,
    signal: opts.signal,
  });
}

function text(r: ExecResult): string {
  return DEC.decode(r.head) + DEC.decode(r.tail);
}

/** Commands start with `echo $$`, so the first line is the process group id */
function pgidOf(r: ExecResult): number {
  return Number(text(r).split("\n")[0]);
}

function expectGroupGone(pgid: number) {
  expect(pgid).toBeGreaterThan(1);
  expect(() => process.kill(-pgid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}

/** For runs that reject: the command writes its pgid to a file before anything else */
function pidFile(name: string): string {
  return path.join(cwd, name);
}

/** A background job that ignores SIGTERM; the shell exits only after the trap is installed */
function ignoringTermJob(name: string): string {
  const ready = path.join(cwd, `${name}.ready`);
  return `(trap '' TERM; : > ${ready}; sleep 100) & while [ ! -e ${ready} ]; do sleep 0.01; done`;
}

/** Keep the output pipe open outside the shell's group, even without a setsid utility. */
function escapedHolder(pidTarget?: string): string {
  const redirect = pidTarget ? ` > "${pidTarget}"` : "";
  return `bun -e 'const p = Bun.spawn(["sleep", "5"], { detached: true, stdout: "inherit", stderr: "inherit" }); console.log(String(p.pid)); p.unref()'${redirect}`;
}

function readPid(file: string): number {
  return Number(readFileSync(file, "utf8").trim());
}

describe("LocalExecutor: basics", () => {
  test("captures output and a zero exit", async () => {
    const r = await run("echo $$; echo hi");
    expect(text(r).split("\n").slice(1).join("\n")).toBe("hi\n");
    expect(r).toMatchObject({
      exitCode: 0,
      signal: null,
      timedOut: false,
      backgroundKilled: false,
      outputLimitHit: false,
      outputDetached: false,
    });
    expect(r.tail.length).toBe(0);
    expect(r.totalBytes).toBe(r.head.length);
    expectGroupGone(pgidOf(r));
  });

  test("reports a non-zero exit code as a result", async () => {
    const r = await run("exit 3");
    expect(r.exitCode).toBe(3);
    expect(r.signal).toBeNull();
  });

  test("captures stderr together with stdout", async () => {
    const r = await run("echo out; echo err >&2");
    expect(text(r).split("\n").sort()).toEqual(["", "err", "out"]);
  });

  test("runs in cwd", async () => {
    const r = await run("pwd");
    expect(text(r)).toBe(`${cwd}\n`);
  });

  test("applies env overrides on top of the inherited environment", async () => {
    process.env.SIFT_EXEC_INHERITED = "from-host";
    try {
      const r = await run('echo "$SIFT_EXEC_INHERITED $SIFT_EXEC_OVERRIDE $PAGER"', {
        env: { SIFT_EXEC_OVERRIDE: "set", PAGER: "cat" },
      });
      expect(text(r)).toBe("from-host set cat\n");
    } finally {
      delete process.env.SIFT_EXEC_INHERITED;
    }
  });

  test("unsetEnv removes inherited variables and wins over overrides", async () => {
    process.env.SIFT_EXEC_SECRET = "leak";
    try {
      const r = await run('env | grep "^SIFT_EXEC_"; echo "$PAGER"', {
        env: { SIFT_EXEC_BOTH: "set", PAGER: "cat" },
        unsetEnv: ["SIFT_EXEC_SECRET", "SIFT_EXEC_BOTH"],
      });
      expect(text(r)).toBe("cat\n");
    } finally {
      delete process.env.SIFT_EXEC_SECRET;
    }
  });

  test("stdin is empty", async () => {
    const r = await run("read x; echo $?");
    expect(text(r)).toBe("1\n");
  });

  test("a missing bash rejects with ENOENT", async () => {
    await expect(run("true", { env: { PATH: "/nonexistent" } })).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("LocalExecutor: process group cleanup", () => {
  test("rechecks a group that temporarily refuses probes after SIGKILL", async () => {
    const kill = process.kill.bind(process);
    let kills = 0;
    let probes = 0;
    const spy = spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal === "SIGKILL") kills++;
      if (signal === 0 && kills && ++probes === 1) {
        throw Object.assign(new Error("group exiting"), { code: "EPERM" });
      }
      return kill(pid, signal);
    });
    try {
      const r = await run("echo $$; yes", {}, { ...FAST, maxOutputBytes: 1024 });
      expect(r.outputLimitHit).toBe(true);
      expect(kills).toBe(1);
      expect(probes).toBeGreaterThan(1);
      expectGroupGone(pgidOf(r));
    } finally {
      spy.mockRestore();
    }
  });

  test("preserves a persistent permission error when checking for leftover jobs", async () => {
    const denied = Object.assign(new Error("permission denied"), { code: "EPERM" });
    const spy = spyOn(process, "kill").mockImplementation(() => {
      throw denied;
    });
    try {
      await expect(run("true")).rejects.toBe(denied);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("LocalExecutor: timeout", () => {
  test.concurrent("kills a command and its background child at the timeout", async () => {
    const start = performance.now();
    const r = await run("echo $$; sleep 100 & sleep 100", { timeoutMs: 300 });
    expect(performance.now() - start).toBeLessThan(2000);
    expect(r).toMatchObject({ timedOut: true, exitCode: null, signal: "SIGTERM" });
    expectGroupGone(pgidOf(r));
  });

  test.concurrent("escalates to SIGKILL when SIGTERM is ignored", async () => {
    const r = await run("echo $$; trap '' TERM; sleep 100", { timeoutMs: 200 });
    expect(r).toMatchObject({ timedOut: true, exitCode: null, signal: "SIGKILL" });
    expectGroupGone(pgidOf(r));
  });

  test.concurrent("waits for the grace period before SIGKILL", async () => {
    const start = performance.now();
    const r = await run(
      "echo $$; trap '' TERM; sleep 100",
      { timeoutMs: 100 },
      { ...FAST, killGraceMs: 600 },
    );
    expect(performance.now() - start).toBeGreaterThanOrEqual(650);
    expect(r.signal).toBe("SIGKILL");
    expectGroupGone(pgidOf(r));
  });

  test.concurrent("keeps output written before the timeout", async () => {
    const r = await run("echo $$; echo before; sleep 100", { timeoutMs: 300 });
    expect(text(r).split("\n")[1]).toBe("before");
  });
});

describe("LocalExecutor: background processes", () => {
  test.concurrent("kills background processes left when the shell exits", async () => {
    const start = performance.now();
    const r = await run("echo $$; sleep 100 & echo started");
    expect(performance.now() - start).toBeLessThan(2000);
    expect(text(r).split("\n").slice(1).join("\n")).toBe("started\n");
    expect(r).toMatchObject({ backgroundKilled: true, timedOut: false, exitCode: 0 });
    expectGroupGone(pgidOf(r));
  });

  test.concurrent("escalates background processes that ignore SIGTERM", async () => {
    const r = await run(`echo $$; ${ignoringTermJob("bg-escalate")}; echo started`);
    expect(r.backgroundKilled).toBe(true);
    expectGroupGone(pgidOf(r));
  });

  test.concurrent("a background job the shell waits for is not killed", async () => {
    const r = await run("(sleep 0.1; echo late) & wait");
    expect(text(r)).toBe("late\n");
    expect(r.backgroundKilled).toBe(false);
  });

  test.concurrent("stops reading when a detached process keeps the output open", async () => {
    const start = performance.now();
    const r = await run(`echo $$; ${escapedHolder()}; echo x`);
    const [pgid, escaped, last] = text(r).split("\n");
    try {
      expect(performance.now() - start).toBeLessThan(2000);
      expect(last).toBe("x");
      expect(r).toMatchObject({ outputDetached: true, backgroundKilled: false, exitCode: 0 });
      expectGroupGone(Number(pgid));
    } finally {
      process.kill(Number(escaped), "SIGKILL");
    }
  });

  test.concurrent(
    "the timeout does not fire during background cleanup after the shell exited",
    async () => {
      const r = await run(
        `echo $$; ${ignoringTermJob("bg-timer")}; echo x`,
        { timeoutMs: 400 },
        { ...FAST, killGraceMs: 1000 },
      );
      expect(r).toMatchObject({ backgroundKilled: true, timedOut: false, exitCode: 0 });
      expectGroupGone(pgidOf(r));
    },
  );

  test.concurrent(
    "the timeout does not fire during the drain wait after the shell exited",
    async () => {
      const r = await run(
        `echo $$; ${escapedHolder()}; echo x`,
        { timeoutMs: 400 },
        { ...FAST, drainTimeoutMs: 1000 },
      );
      const escaped = Number(text(r).split("\n")[1]);
      try {
        expect(r).toMatchObject({ outputDetached: true, timedOut: false, exitCode: 0 });
      } finally {
        process.kill(escaped, "SIGKILL");
      }
    },
  );
});

describe("LocalExecutor: cancel", () => {
  test.concurrent(
    "an already-aborted signal rejects with its reason and spawns nothing",
    async () => {
      const file = pidFile("never.pid");
      const controller = new AbortController();
      const reason = new Error("stop");
      controller.abort(reason);
      await expect(run(`echo $$ > ${file}`, { signal: controller.signal })).rejects.toBe(reason);
      expect(() => readFileSync(file)).toThrow();
    },
  );

  test.concurrent("a string abort reason is rethrown as-is", async () => {
    const controller = new AbortController();
    controller.abort("ctrl-c");
    await expect(run("true", { signal: controller.signal })).rejects.toBe("ctrl-c");
  });

  test.concurrent(
    "aborting a running command kills its group and rejects with the reason",
    async () => {
      const file = pidFile("abort.pid");
      const controller = new AbortController();
      const reason = new Error("cancelled by user");
      setTimeout(() => controller.abort(reason), 150);
      const start = performance.now();
      await expect(
        run(`echo $$ > ${file}; sleep 100 & sleep 100`, { signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(performance.now() - start).toBeLessThan(2000);
      expectGroupGone(readPid(file));
    },
  );

  test.concurrent("abort skips the SIGTERM grace", async () => {
    const file = pidFile("abort-grace.pid");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const start = performance.now();
    await expect(
      run(
        `echo $$ > ${file}; trap '' TERM; sleep 100`,
        { signal: controller.signal },
        { ...FAST, killGraceMs: 5000 },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(performance.now() - start).toBeLessThan(2000);
    expectGroupGone(readPid(file));
  });

  test.concurrent("abort interrupts a timeout's grace wait", async () => {
    const file = pidFile("abort-timeout.pid");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 400);
    const start = performance.now();
    await expect(
      run(
        `echo $$ > ${file}; trap '' TERM; sleep 100`,
        { signal: controller.signal, timeoutMs: 100 },
        { ...FAST, killGraceMs: 5000 },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(performance.now() - start).toBeLessThan(2000);
    expectGroupGone(readPid(file));
  });

  test.concurrent("abort interrupts the grace wait for leftover background processes", async () => {
    const file = pidFile("abort-bg.pid");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const start = performance.now();
    await expect(
      run(
        `echo $$ > ${file}; ${ignoringTermJob("abort-bg")}; echo x`,
        { signal: controller.signal },
        { ...FAST, killGraceMs: 5000 },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(performance.now() - start).toBeLessThan(2000);
    expectGroupGone(readPid(file));
  });

  test.concurrent("abort interrupts the drain wait", async () => {
    const file = pidFile("abort-drain.pid");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    const start = performance.now();
    await expect(
      run(
        `echo $$ > ${file}; ${escapedHolder(`${file}.escaped`)}`,
        { signal: controller.signal },
        { ...FAST, drainTimeoutMs: 5000 },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    try {
      expect(performance.now() - start).toBeLessThan(2000);
      expectGroupGone(readPid(file));
    } finally {
      process.kill(readPid(`${file}.escaped`), "SIGKILL");
    }
  });
});

describe("LocalExecutor: output limit", () => {
  test("kills the group with SIGKILL and no grace once output passes the limit", async () => {
    const start = performance.now();
    const r = await run("echo $$; yes", {}, { ...FAST, killGraceMs: 5000 });
    expect(performance.now() - start).toBeLessThan(2000);
    expect(r).toMatchObject({ outputLimitHit: true, exitCode: null, signal: "SIGKILL" });
    expect(r.totalBytes).toBeGreaterThan(1024 * 1024);
    expectGroupGone(pgidOf(r));
  });

  test("keeps the head and tail of long output", async () => {
    const r = await run(
      "printf 'START'; head -c 100000 /dev/zero | tr '\\0' 'x'; printf 'END'",
      {},
      { ...FAST, headBytes: 10, tailBytes: 10 },
    );
    expect(DEC.decode(r.head)).toBe("STARTxxxxx");
    expect(DEC.decode(r.tail)).toBe("xxxxxxxEND");
    expect(r.totalBytes).toBe(100_008);
    expect(r.totalLines).toBe(0);
    expect(r.outputLimitHit).toBe(false);
  });
});
