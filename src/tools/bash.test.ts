import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExecOptions, ExecResult, Executor } from "../exec/executor";
import { LocalExecutor } from "../exec/local";
import { CREDENTIAL_ENV_NAMES } from "../provider/credentials";
import type { ToolCall } from "../provider/types";
import { COMMAND_ENV, createBashTool } from "./bash";
import { ReadTracker } from "./read_tracker";
import { createRegistry, type ToolContext } from "./registry";
import { Workspace } from "./workspace";

const ENC = new TextEncoder();

let root: string;
let ctx: ToolContext;

beforeAll(async () => {
  root = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-bash-")));
  ctx = { ws: new Workspace(root), reads: new ReadTracker() };
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function result(overrides: Partial<ExecResult> & { output?: string } = {}): ExecResult {
  const { output = "", ...rest } = overrides;
  const head = ENC.encode(output);
  return {
    head,
    tail: new Uint8Array(0),
    totalBytes: head.length,
    totalLines: output.split("\n").length - 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    backgroundKilled: false,
    outputLimitHit: false,
    outputDetached: false,
    ...rest,
  };
}

class FakeExecutor implements Executor {
  calls: { command: string; opts: ExecOptions }[] = [];
  constructor(private readonly respond: () => Promise<ExecResult> | ExecResult) {}
  async run(command: string, opts: ExecOptions): Promise<ExecResult> {
    this.calls.push({ command, opts });
    return this.respond();
  }
}

function call(args: unknown): ToolCall {
  return {
    id: "call_1",
    type: "function",
    function: { name: "bash", arguments: JSON.stringify(args) },
  };
}

async function dispatchWith(
  exec: Executor,
  args: unknown = { command: "true" },
  context: ToolContext = ctx,
) {
  return createRegistry([createBashTool(exec)]).dispatch(context, call(args));
}

async function format(r: ExecResult, args: unknown = { command: "true" }): Promise<string> {
  const out = await dispatchWith(new FakeExecutor(() => r), args);
  expect(out.error).toBeUndefined();
  return out.content;
}

describe("bash: result format", () => {
  test("output followed by the exit code", async () => {
    expect(await format(result({ output: "hi\n" }))).toBe("hi\n[exit code 0]");
  });

  test("non-zero exit is a normal result", async () => {
    expect(await format(result({ output: "boom\n", exitCode: 2 }))).toBe("boom\n[exit code 2]");
  });

  test("empty output", async () => {
    expect(await format(result())).toBe("[no output]\n[exit code 0]");
  });

  test("only one trailing newline is removed", async () => {
    expect(await format(result({ output: "a\n\n" }))).toBe("a\n\n[exit code 0]");
  });

  test("output without a trailing newline is kept as is", async () => {
    expect(await format(result({ output: "a" }))).toBe("a\n[exit code 0]");
  });

  test("a leading BOM in head or tail is kept", async () => {
    const r = result({
      output: "\uFEFFa\n",
      tail: ENC.encode("\uFEFFz\n"),
      totalBytes: 100,
      totalLines: 2,
    });
    expect(await format(r)).toBe("\uFEFFa\n[truncated: 90 bytes omitted]\n\uFEFFz\n[exit code 0]");
  });

  test("a signal replaces the exit code", async () => {
    expect(await format(result({ exitCode: null, signal: "SIGTERM" }))).toBe(
      "[no output]\n[killed by SIGTERM]",
    );
  });

  test("timeout note names the timeout in ms", async () => {
    const r = result({ output: "x\n", timedOut: true, exitCode: null, signal: "SIGTERM" });
    expect(await format(r, { command: "sleep 9", timeout: 1500 })).toBe(
      "x\n[timed out after 1500 ms; the command and its child processes were killed]\n[killed by SIGTERM]",
    );
  });

  test("timeout note uses the default timeout when none is given", async () => {
    const r = result({ timedOut: true, exitCode: null, signal: "SIGTERM" });
    expect(await format(r)).toContain("[timed out after 120000 ms;");
  });

  test("background note", async () => {
    expect(await format(result({ output: "started\n", backgroundKilled: true }))).toBe(
      "started\n[background processes were stopped when the command exited]\n[exit code 0]",
    );
  });

  test("detached note", async () => {
    expect(await format(result({ output: "x\n", outputDetached: true }))).toBe(
      "x\n[stopped reading output: a detached process still holds it open]\n[exit code 0]",
    );
  });

  test("output limit note", async () => {
    const r = result({ output: "y\n", outputLimitHit: true, exitCode: null, signal: "SIGKILL" });
    expect(await format(r)).toBe(
      "y\n[output exceeded 64 MiB; the command and its child processes were killed]\n[killed by SIGKILL]",
    );
  });

  test("all notes appear in a fixed order", async () => {
    const r = result({
      output: "o\n",
      outputLimitHit: true,
      outputDetached: true,
      backgroundKilled: true,
      timedOut: true,
      exitCode: 137,
    });
    expect(await format(r)).toBe(
      [
        "o",
        "[output exceeded 64 MiB; the command and its child processes were killed]",
        "[stopped reading output: a detached process still holds it open]",
        "[background processes were stopped when the command exited]",
        "[timed out after 120000 ms; the command and its child processes were killed]",
        "[exit code 137]",
      ].join("\n"),
    );
  });
});

describe("bash: truncation", () => {
  test("cuts at line boundaries and counts the omitted lines", async () => {
    const r = result({
      head: ENC.encode("line1\nli"),
      tail: ENC.encode("ne9\nend\n"),
      totalBytes: 1000,
      totalLines: 100,
    });
    expect(await format(r)).toBe("line1\n[truncated: 98 lines omitted]\nend\n[exit code 0]");
  });

  test("one omitted line is singular", async () => {
    const r = result({
      head: ENC.encode("a\nb"),
      tail: ENC.encode("c\nd"),
      totalBytes: 50,
      totalLines: 2,
    });
    expect(await format(r)).toBe("a\n[truncated: 1 line omitted]\nd\n[exit code 0]");
  });

  test("counts bytes when the omitted part holds no whole line", async () => {
    const r = result({
      head: ENC.encode("a\n"),
      tail: ENC.encode("z"),
      totalBytes: 10,
      totalLines: 1,
    });
    expect(await format(r)).toBe("a\n[truncated: 7 bytes omitted]\nz\n[exit code 0]");
  });

  test("a single long line is cut at character boundaries", async () => {
    const euro = ENC.encode("€");
    const r = result({
      head: Uint8Array.of(0x61, euro[0] as number),
      tail: Uint8Array.of(euro[2] as number, 0x62),
      totalBytes: 100,
      totalLines: 0,
    });
    expect(await format(r)).toBe("a\n[truncated: 98 bytes omitted]\nb\n[exit code 0]");
  });

  test("keeps a final line whose only newline ends the tail", async () => {
    const r = result({
      head: ENC.encode("x\ny"),
      tail: ENC.encode("long last line\n"),
      totalBytes: 100,
      totalLines: 5,
    });
    expect(await format(r)).toBe("x\n[truncated: 3 lines omitted]\nlong last line\n[exit code 0]");
  });

  test("keeps a head whose only newline is its first byte", async () => {
    const r = result({
      head: ENC.encode("\nabc"),
      tail: ENC.encode("y\nz"),
      totalBytes: 100,
      totalLines: 4,
    });
    expect(await format(r)).toBe("\nabc\n[truncated: 3 lines omitted]\nz\n[exit code 0]");
  });

  test("an empty tail still gets the marker when bytes were omitted", async () => {
    const r = result({ head: ENC.encode("a\nb"), totalBytes: 100, totalLines: 10 });
    expect(await format(r)).toBe("a\n[truncated: 9 lines omitted]\n[exit code 0]");
  });

  test("invalid UTF-8 in full output does not throw", async () => {
    const r = result({ head: Uint8Array.of(0x66, 0xff, 0x0a), totalBytes: 3 });
    expect(await format(r)).toBe("f�\n[exit code 0]");
  });
});

describe("bash: executor options", () => {
  test("passes the command, workspace root, env, default timeout and signal", async () => {
    const fake = new FakeExecutor(() => result());
    const controller = new AbortController();
    await dispatchWith(fake, { command: "make test" }, { ...ctx, signal: controller.signal });
    expect(fake.calls).toHaveLength(1);
    const [only] = fake.calls;
    expect(only?.command).toBe("make test");
    expect(only?.opts).toEqual({
      cwd: root,
      env: COMMAND_ENV,
      unsetEnv: CREDENTIAL_ENV_NAMES,
      timeoutMs: 120_000,
      signal: controller.signal,
    });
  });

  test("extra credential names are removed along with the built-in ones, without duplicates", async () => {
    const fake = new FakeExecutor(() => result());
    const tool = createBashTool(fake, ["MY_KEY", "OPENAI_API_KEY"]);
    await createRegistry([tool]).dispatch(ctx, call({ command: "true" }));
    expect(fake.calls[0]?.opts.unsetEnv).toEqual([...CREDENTIAL_ENV_NAMES, "MY_KEY"]);
  });

  test("env disables pagers, prompts, editors and color and does not set CI", () => {
    expect(COMMAND_ENV).toEqual({
      PAGER: "cat",
      GIT_PAGER: "cat",
      GIT_TERMINAL_PROMPT: "0",
      GIT_EDITOR: "true",
      GIT_SEQUENCE_EDITOR: "true",
      EDITOR: "true",
      VISUAL: "true",
      TERM: "dumb",
      NO_COLOR: "1",
    });
  });

  test("passes an explicit timeout", async () => {
    const fake = new FakeExecutor(() => result());
    await dispatchWith(fake, { command: "true", timeout: 600_000 });
    expect(fake.calls[0]?.opts.timeoutMs).toBe(600_000);
  });

  for (const timeout of [0, -5, 600_001, 1.5, "5000"]) {
    test(`rejects timeout ${JSON.stringify(timeout)} as invalid_args`, async () => {
      const fake = new FakeExecutor(() => result());
      const out = await dispatchWith(fake, { command: "true", timeout });
      expect(out.error).toBe("invalid_args");
      expect(fake.calls).toHaveLength(0);
    });
  }

  test("rejects an empty command as invalid_args", async () => {
    const fake = new FakeExecutor(() => result());
    const out = await dispatchWith(fake, { command: "" });
    expect(out.error).toBe("invalid_args");
    expect(fake.calls).toHaveLength(0);
  });
});

describe("bash: errors", () => {
  test("a missing bash binary is a tool error", async () => {
    const enoent = Object.assign(new Error('Executable not found in $PATH: "bash"'), {
      code: "ENOENT",
    });
    const out = await dispatchWith(
      new FakeExecutor(() => {
        throw enoent;
      }),
    );
    expect(out).toEqual({
      content: "error: bash: could not start bash: not found on PATH",
      error: "tool_error",
    });
  });

  test("a deleted workspace directory is a tool error", async () => {
    const gone = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-bash-gone-")));
    const goneCtx = { ws: new Workspace(gone), reads: new ReadTracker() };
    await rm(gone, { recursive: true });
    const out = await dispatchWith(new LocalExecutor(), { command: "true" }, goneCtx);
    expect(out).toEqual({
      content: "error: bash: the workspace directory no longer exists",
      error: "tool_error",
    });
  });

  test("a null byte in the command is a tool error", async () => {
    const fake = new FakeExecutor(() => result());
    const out = await dispatchWith(fake, { command: "echo a\u0000b" });
    expect(out).toEqual({
      content: "error: bash: command contains a null byte",
      error: "tool_error",
    });
    expect(fake.calls).toHaveLength(0);
  });

  test("an abort reason propagates out of dispatch unchanged", async () => {
    const reason = new DOMException("The operation was aborted.", "AbortError");
    await expect(
      dispatchWith(
        new FakeExecutor(() => {
          throw reason;
        }),
      ),
    ).rejects.toBe(reason);
  });

  test("other executor errors propagate unchanged", async () => {
    const bug = new TypeError("bug");
    await expect(
      dispatchWith(
        new FakeExecutor(() => {
          throw bug;
        }),
      ),
    ).rejects.toBe(bug);
  });
});

describe("bash: with LocalExecutor", () => {
  const local = new LocalExecutor({ killGraceMs: 100, drainTimeoutMs: 300 });

  test("runs in the workspace root and reports the exit code", async () => {
    const out = await dispatchWith(local, { command: "pwd; exit 2" });
    expect(out).toEqual({ content: `${root}\n[exit code 2]` });
  });

  test("commands cannot see the provider API keys", async () => {
    const saved = CREDENTIAL_ENV_NAMES.map((name) => [name, process.env[name]] as const);
    for (const name of CREDENTIAL_ENV_NAMES) process.env[name] = `secret-${name}`;
    try {
      const out = await dispatchWith(local, {
        command: 'echo "[$OPENAI_API_KEY][$DEEPSEEK_API_KEY]"; env | grep -c _API_KEY=secret',
      });
      expect(out.content).toBe("[][]\n0\n[exit code 1]");
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("commands cannot see the extra credential names passed to the tool", async () => {
    const saved = process.env.SIFT_TEST_KEY;
    process.env.SIFT_TEST_KEY = "secret";
    try {
      const tool = createBashTool(local, ["SIFT_TEST_KEY"]);
      const out = await createRegistry([tool]).dispatch(
        ctx,
        call({
          command: 'echo "[$SIFT_TEST_KEY]"',
        }),
      );
      expect(out.content).toBe("[]\n[exit code 0]");
    } finally {
      if (saved === undefined) delete process.env.SIFT_TEST_KEY;
      else process.env.SIFT_TEST_KEY = saved;
    }
  });

  test("commands see the env overrides", async () => {
    const out = await dispatchWith(local, {
      command: 'echo "$PAGER $GIT_PAGER $GIT_TERMINAL_PROMPT $TERM $NO_COLOR"',
    });
    expect(out.content).toBe("cat cat 0 dumb 1\n[exit code 0]");
  });

  test("git log does not wait on a pager", async () => {
    const repo = path.join(root, "repo");
    const out = await dispatchWith(local, {
      command:
        `git init -q ${repo} && cd ${repo} && ` +
        "git -c user.name=t -c user.email=t@t commit -q --allow-empty -m first && git log --format=%s",
      timeout: 10_000,
    });
    expect(out.content).toBe("first\n[exit code 0]");
  });

  test("rebase -i ignores a configured sequence editor", async () => {
    const repo = path.join(root, "rebase-repo");
    const out = await dispatchWith(local, {
      command:
        `git init -q ${repo} && cd ${repo} && ` +
        "git config user.name t && git config user.email t@t && " +
        "git commit -q --allow-empty -m one && git commit -q --allow-empty -m two && " +
        "git config sequence.editor false && git rebase -q -i HEAD~1 && git log --format=%s",
      timeout: 10_000,
    });
    expect(out.content).toBe("two\none\n[exit code 0]");
  });

  test("a runaway background child is killed at the timeout", async () => {
    const out = await dispatchWith(local, { command: "sleep 100 & sleep 100", timeout: 200 });
    expect(out.content).toBe(
      "[no output]\n[timed out after 200 ms; the command and its child processes were killed]\n[killed by SIGTERM]",
    );
  });
});

describe("bash: definition", () => {
  test("description is static", () => {
    const tool = createBashTool(new FakeExecutor(() => result()));
    expect(tool.definition.function.description).toBe(
      "Run a bash command in the workspace root, for builds, tests, installs, git and other programs. " +
        "Do not use it to read, search or edit files: use read_file instead of cat/head/tail, " +
        "grep and glob instead of grep/rg/find, and edit_file or write_file instead of sed, awk or redirection. " +
        "Each call starts a fresh shell in the workspace root, so cd and exported variables do not carry over; " +
        "chain steps with && in one command. " +
        "stdin is empty, so interactive prompts fail. " +
        "Background processes are stopped when the command exits. " +
        "stdout and stderr are combined; output over 32 KiB keeps its first 8 KiB and last 24 KiB. " +
        "The exit code is always reported.",
    );
  });

  test("timeout field is documented in milliseconds", () => {
    const tool = createBashTool(new FakeExecutor(() => result()));
    const params = tool.definition.function.parameters as {
      properties: { timeout: { description: string } };
      required: string[];
    };
    expect(params.properties.timeout.description).toBe("Milliseconds; default 120000, max 600000");
    expect(params.required).toEqual(["command"]);
  });
});
