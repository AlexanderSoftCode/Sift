import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readdirSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { APIError } from "../provider/errors";
import { calls, type Script, ScriptedProvider, text, toolCall } from "../provider/scripted";
import type { Provider } from "../provider/types";
import { callUsage, UNKNOWN_USAGE } from "../provider/types";
import { RipgrepNotFoundError, resolveRipgrep } from "../tools/ripgrep";
import { LogRecord } from "../trace/schema";
import { ONE_SHOT_NOTICE } from "./context";
import { Defaults } from "./defaults";
import type { CancelSignal, SignalSource } from "./exit";
import { SYSTEM_PROMPT } from "./prompt";
import { type CliOptions, type ProviderSettings, runCli } from "./run";
import { describeTurnEnd } from "./tui/turn";
import { MemoryStream } from "./test_streams";
import type { InteractiveOptions } from "./tui/interactive";
import { TestScreen } from "./tui/test_screen";

const KEY = "sk-test-0123456789";

function parseLog(log: string): LogRecord[] {
  return log
    .trimEnd()
    .split("\n")
    .map((line) => LogRecord.parse(JSON.parse(line)));
}

class FakeSignals implements SignalSource {
  readonly listeners = new Map<CancelSignal, Set<() => void>>();
  on(signal: CancelSignal, listener: () => void) {
    if (!this.listeners.has(signal)) this.listeners.set(signal, new Set());
    this.listeners.get(signal)?.add(listener);
  }
  off(signal: CancelSignal, listener: () => void) {
    this.listeners.get(signal)?.delete(listener);
  }
  send(signal: CancelSignal) {
    for (const listener of this.listeners.get(signal) ?? []) listener();
  }
  count(): number {
    return [...this.listeners.values()].reduce((n, set) => n + set.size, 0);
  }
}

let base: string;
let root: string;
let configFile: string;

beforeEach(async () => {
  base = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-cli-")));
  root = path.join(base, "repo");
  await mkdir(root);
  configFile = path.join(base, "config.json");
  await writeConfig({});
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function writeConfig(extra: Record<string, unknown>) {
  await writeFile(
    configFile,
    JSON.stringify({
      provider: "example",
      model: "test-model",
      providers: { example: { baseUrl: "https://api.example.com/v1", apiKeyEnv: "SIFT_TEST_KEY" } },
      ...extra,
    }),
  );
}

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly provider?: ScriptedProvider;
  readonly settings?: ProviderSettings;
  readonly signals: FakeSignals;
  readonly exits: number[];
}

async function cli(
  argv: string[],
  script: Script | Provider = [{ reply: text("ok") }],
  extra: Partial<CliOptions> = {},
): Promise<Run> {
  const stdout = new MemoryStream();
  const stderr = new MemoryStream();
  const signals = new FakeSignals();
  const exits: number[] = [];
  const provider =
    Array.isArray(script) || typeof script === "function"
      ? new ScriptedProvider(script as Script)
      : (script as Provider);
  let settings: ProviderSettings | undefined;
  const code = await runCli({
    argv,
    cwd: root,
    stdout,
    stderr,
    stdinIsTTY: false,
    signals,
    exit: (c) => exits.push(c),
    now: () => new Date(2026, 11, 6, 9, 30),
    createProvider: (s) => {
      settings = s;
      return provider;
    },
    rgPath: resolveRipgrep,
    ...extra,
    env: { XDG_STATE_HOME: base, XDG_CONFIG_HOME: base, ...(extra.env ?? { SIFT_TEST_KEY: KEY }) },
  });
  return {
    code,
    stdout: stdout.text,
    stderr: stderr.text,
    ...(provider instanceof ScriptedProvider ? { provider } : {}),
    ...(settings ? { settings } : {}),
    signals,
    exits,
  };
}

const run = (script?: Script | Provider, extraArgs: string[] = [], extra?: Partial<CliOptions>) =>
  cli(["-p", "do it", "--config", configFile, ...extraArgs], script, extra);

describe("runCli: a successful run", () => {
  test("prints the final reply on stdout only and exits 0", async () => {
    const r = await run([{ reply: text("All done.") }]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("All done.\n");
    expect(r.stderr).toBe("");
  });

  test("sends the fixed system prompt and one context message", async () => {
    const r = await run();
    const messages = r.provider?.requests[0]?.messages;
    expect(messages).toEqual([
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: `<environment>\nOS: ${process.platform} ${process.arch}\nWorkspace: ${root}\nDate: 2026-12-06\n${ONE_SHOT_NOTICE}\n</environment>\n\ndo it`,
      },
    ]);
  });

  test("the system prompt has no date, path or other varying value", () => {
    expect(SYSTEM_PROMPT).not.toMatch(/\d{4}-\d{2}-\d{2}|\/home|\/tmp|linux|darwin/);
  });

  test("AGENTS.md goes in the context message; --no-context-file and contextFile: false leave it out", async () => {
    await writeFile(path.join(root, "AGENTS.md"), "Use bun.\n");
    const withFile = await run();
    expect(withFile.provider?.requests[0]?.messages[1]?.content).toStartWith(
      '<project_instructions path="AGENTS.md">',
    );

    const flagged = await run(undefined, ["--no-context-file"]);
    expect(flagged.provider?.requests[0]?.messages[1]?.content).toStartWith("<environment>");

    await writeConfig({ contextFile: false });
    const configured = await run();
    expect(configured.provider?.requests[0]?.messages[1]?.content).toStartWith("<environment>");
  });

  test("--date pins the date", async () => {
    const r = await run(undefined, ["--date", "2025-01-02"]);
    expect(r.provider?.requests[0]?.messages[1]?.content).toContain("Date: 2025-01-02\n");
  });

  test("the provider gets baseUrl and model from the file, the key from the env; --model overrides the model", async () => {
    expect((await run()).settings).toEqual({
      baseUrl: "https://api.example.com/v1",
      model: "test-model",
      apiKey: KEY,
    });
    expect((await run(undefined, ["-m", "other"])).settings?.model).toBe("other");
  });

  test("tool turns print narration and tool lines on stderr, not stdout", async () => {
    await writeFile(path.join(root, "a.txt"), "hello\n");
    const r = await run([
      {
        reply: {
          role: "assistant",
          content: "Let me read it.",
          tool_calls: [toolCall("c1", "read_file", { path: "a.txt" })],
        },
      },
      { reply: calls(toolCall("c2", "read_file", { path: "missing.txt" })) },
      { reply: text("It says hello.") },
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("It says hello.\n");
    expect(r.stderr).toBe(
      "Let me read it.\n· read_file: a.txt\n· read_file: missing.txt\n  error: read_file: file not found: missing.txt\n",
    );
  });

  test("the bash tool hides the configured key variable from commands", async () => {
    const saved = process.env.SIFT_TEST_KEY;
    process.env.SIFT_TEST_KEY = KEY;
    try {
      const r = await run([
        { reply: calls(toolCall("c1", "bash", { command: 'echo "[$SIFT_TEST_KEY]"' })) },
        { reply: text("ok") },
      ]);
      const toolResult = r.provider?.requests[1]?.messages.at(-1);
      expect(toolResult).toMatchObject({ role: "tool", content: "[]\n[exit code 0]" });
    } finally {
      if (saved === undefined) delete process.env.SIFT_TEST_KEY;
      else process.env.SIFT_TEST_KEY = saved;
    }
  });

  test("signal listeners are removed when the run ends", async () => {
    const r = await run();
    expect(r.signals.count()).toBe(0);
  });
});

describe("runCli: exit codes and end lines", () => {
  test("a provider error exits 1 with the message, the key redacted", async () => {
    const err = new APIError("auth", `Incorrect API key provided: ${KEY}`, { status: 401 });
    const r = await run([{ error: err }]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("sift: error: provider: Incorrect API key provided: [redacted]\n");
  });

  test("an empty reply exits 1", async () => {
    const r = await run([{ reply: text("") }]);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe("sift: error: the model sent an empty reply\n");
  });

  test("a content-filtered reply exits 1 and still prints its text", async () => {
    const r = await run([{ reply: text("partial"), finishReason: "content_filter" }]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("partial\n");
    expect(r.stderr).toBe("sift: error: the provider's content filter stopped the reply\n");
  });

  test("the configured turn limit exits 3", async () => {
    await writeConfig({ maxTurns: 2 });
    const r = await run(() => ({ reply: calls(toolCall("c", "glob", { pattern: "*.nope" })) }));
    expect(r.code).toBe(3);
    expect(r.stderr).toEndWith("sift: stopped: turn limit reached (2 turns)\n");
    expect(r.provider?.requests).toHaveLength(2);
  });

  test("the configured run token limit exits 7", async () => {
    await writeConfig({ maxRunTokens: 1500 });
    const r = await run(() => ({
      reply: calls(toolCall("c", "glob", { pattern: "*.nope" })),
      usage: callUsage({ inputTokens: 900, outputTokens: 100 }),
    }));
    expect(r.code).toBe(7);
    expect(r.provider?.requests).toHaveLength(2);
    expect(r.stderr).toEndWith("sift: stopped: run token limit reached (1,500 tokens)\n");
  });

  test("an output limit exits 4 and prints the cut-off reply", async () => {
    const r = await run([{ reply: text("a long answ"), finishReason: "length" }]);
    expect(r.code).toBe(4);
    expect(r.stdout).toBe("a long answ\n");
    expect(r.stderr).toBe("sift: stopped: the reply reached the model's output token limit\n");
  });

  test("a context overflow exits 5", async () => {
    const err = new APIError("bad_request", "too long", { status: 400, code: "context_length" });
    const r = await run([{ error: err }]);
    expect(r.code).toBe(5);
    expect(r.stderr).toBe("sift: stopped: the conversation outgrew the model's context window\n");
  });

  test("a plain exception from the provider is a provider error, exit 1", async () => {
    const provider: Provider = {
      // eslint-disable-next-line require-yield -- throws before yielding
      async *stream() {
        throw new Error("boom");
      },
    };
    const r = await run(provider, [], {
      createProvider: () => provider,
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toBe("sift: error: provider: boom\n");
  });

  test("a non-EPIPE stdout error turns exit 0 into 1", async () => {
    const enospc = () => Object.assign(new Error("write ENOSPC"), { code: "ENOSPC" });
    const r = await run(undefined, [], { stdout: new MemoryStream(enospc) });
    expect(r.code).toBe(1);
    expect(r.stderr).toBe("sift: error: could not write the reply: ENOSPC\n");
  });

  test("EPIPE on stdout keeps exit 0", async () => {
    const epipe = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const r = await run(undefined, [], { stdout: new MemoryStream(epipe) });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
  });

  test("a non-EPIPE stdout error keeps a non-zero code", async () => {
    const enospc = () => Object.assign(new Error("write ENOSPC"), { code: "ENOSPC" });
    const r = await run([{ reply: text("x"), finishReason: "length" }], [], {
      stdout: new MemoryStream(enospc),
    });
    expect(r.code).toBe(4);
  });
});

describe("runCli: signals", () => {
  function hanging(onStart: () => void): Provider {
    return {
      async *stream(_req, signal) {
        onStart();
        if (!signal.aborted) {
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
        }
        signal.throwIfAborted();
        yield* [];
      },
    };
  }

  test.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)("%s cancels the run and exits %i", async (signal, expected) => {
    const signals = new FakeSignals();
    const provider = hanging(() => signals.send(signal));
    const r = await cli(["-p", "t", "--config", configFile], provider, { signals });
    expect(r.code).toBe(expected);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("sift: cancelling…\nsift: cancelled\n");
  });

  test("a second signal exits at once with the first signal's code", async () => {
    const signals = new FakeSignals();
    const exits: number[] = [];
    const provider = hanging(() => {
      signals.send("SIGTERM");
      signals.send("SIGINT");
    });
    await cli(["-p", "t", "--config", configFile], provider, {
      signals,
      exit: (c) => exits.push(c),
    });
    expect(exits).toEqual([143]);
  });

  test("a signal after the final reply still exits 128+n", async () => {
    const signals = new FakeSignals();
    const provider: Provider = {
      async *stream() {
        yield {
          type: "done",
          message: text("finished"),
          finishReason: "stop",
          usage: UNKNOWN_USAGE,
        };
        signals.send("SIGINT");
      },
    };
    const r = await cli(["-p", "t", "--config", configFile], provider, { signals });
    expect(r.code).toBe(130);
    expect(r.stdout).toBe("finished\n");
  });
});

describe("runCli: usage and config errors exit 2 before any request", () => {
  test("no config file", async () => {
    const missing = path.join(base, "none.json");
    const r = await cli(["-p", "t", "--config", missing]);
    expect(r.code).toBe(2);
    expect(r.provider?.requests.length).toBe(0);
    expect(r.stderr).toBe(
      `sift: no config file at ${missing}\nFor a ChatGPT plan, sign in with sift login if needed and use { "provider": "chatgpt", "model": "<model>" }.\nFor an API key, use { "provider": "openai", "model": "<model>", "providers": { "openai": { "baseUrl": "https://api.openai.com/v1", "apiKeyEnv": "OPENAI_API_KEY" } } }.\n`,
    );
  });

  test("the default config path comes from XDG_CONFIG_HOME", async () => {
    const r = await cli(["-p", "t"], undefined, { env: { XDG_CONFIG_HOME: base } });
    expect(r.stderr).toContain(`no config file at ${base}/sift/config.json`);
  });

  test.each([undefined, "", "   "])(
    "a missing or blank key (%j) names the variable",
    async (value) => {
      const env = value === undefined ? {} : { SIFT_TEST_KEY: value };
      const r = await run(undefined, [], { env });
      expect(r.code).toBe(2);
      expect(r.stderr).toBe(
        `sift: SIFT_TEST_KEY is not set; it should hold the API key (apiKeyEnv in ${configFile})\n`,
      );
    },
  );

  test("unknown config fields warn and the run goes on", async () => {
    await writeConfig({ temperature: 0 });
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.stderr).toBe(`sift: warning: ${configFile}: unknown field "temperature" ignored\n`);
  });

  test("missing ripgrep exits 2", async () => {
    const r = await run(undefined, [], {
      rgPath: () => {
        throw new RipgrepNotFoundError("ripgrep (rg) not found; run `bun run fetch-rg`");
      },
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toBe("sift: ripgrep (rg) not found; run `bun run fetch-rg`\n");
  });

  test("a bad flag exits 2 with a pointer to --help", async () => {
    const r = await cli(["-p", "t", "--yolo"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toEndWith("\nRun sift --help for usage.\n");
  });

  test("bare sift with piped stdin prints usage to stderr and exits 2", async () => {
    const r = await cli([]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toStartWith("sift: no prompt given\n\nUsage: sift");
  });

  test("bare sift in a terminal launches interactive mode with prepared options", async () => {
    let launched: InteractiveOptions | undefined;
    const r = await cli(["--config", configFile, "-m", "interactive-model"], undefined, {
      stdinIsTTY: true,
      runInteractive: async (opts) => {
        launched = opts;
        return 0;
      },
    });
    expect(r.code).toBe(0);
    expect(launched?.session.model).toBe("interactive-model");
    expect(launched?.session.workspaceRoot).toBe(root);
  });

  test("--help prints to stdout and exits 0", async () => {
    const r = await cli(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toStartWith("Usage: sift");
    expect(r.stderr).toBe("");
  });
});

test("inactive provider credentials are hidden from bash, diagnostics and replies", async () => {
  const secret = "inactive-secret-value";
  const saved = process.env.SIFT_INACTIVE;
  process.env.SIFT_INACTIVE = secret;
  try {
    const baseUrl = "https://api.example.com/v1";
    await writeConfig({
      providers: {
        example: { baseUrl, apiKeyEnv: "SIFT_TEST_KEY" },
        other: { baseUrl, apiKeyEnv: "SIFT_INACTIVE" },
        missing: { baseUrl, apiKeyEnv: "NO_KEY" },
      },
    });
    const r = await run(
      [
        {
          reply: {
            ...calls(toolCall("c", "bash", { command: 'echo "[$SIFT_INACTIVE]"' })),
            content: secret,
          },
        },
        { reply: text(secret) },
      ],
      [],
      { env: { SIFT_TEST_KEY: KEY, SIFT_INACTIVE: secret } },
    );
    expect(r.provider?.requests[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      content: "[]\n[exit code 0]",
    });
    expect(r.stdout).toBe("[redacted]\n");
    expect(r.stderr).toContain("[redacted]");
    expect(r.stderr).not.toContain(secret);
  } finally {
    if (saved === undefined) delete process.env.SIFT_INACTIVE;
    else process.env.SIFT_INACTIVE = saved;
  }
});

test("interactive defaults are scoped by config, provider and model, leaving one-shot requests alone", async () => {
  const config = { provider: "example", model: "test-model" };
  const saved = { provider: "second", model: "org/a", effort: "high" };
  const endpoint = { baseUrl: "https://api.example.com/v1", apiKeyEnv: "SIFT_TEST_KEY" };
  await writeConfig({ providers: { example: endpoint, second: endpoint } });
  const defaults = new Defaults(configFile, config);
  await defaults.save("model", saved);
  await defaults.save("effort", saved);
  const other = new Defaults(path.join(base, "other.json"), config);
  await other.load([]);
  expect(other.model).toEqual(config);
  await other.save("effort", { ...saved, effort: "low" });
  const interactive = (args: string[]) =>
    cli(["--config", configFile, ...args], undefined, {
      stdinIsTTY: true,
      runInteractive: async () => 0,
    });
  expect((await interactive([])).settings).toMatchObject({ model: "org/a", effort: "high" });
  expect((await interactive(["--model", "alt"])).settings?.effort).toBeUndefined();
  expect((await run()).settings?.model).toBe("test-model");
  await defaults.save("effort", { ...saved, effort: undefined });
  expect((await interactive([])).settings?.effort).toBeUndefined();
  expect(await Bun.file(path.join(base, "defaults.json")).json()).toEqual({
    version: 1,
    configs: {
      "config.json": { selection: { provider: "second", model: "org/a" } },
      "other.json": { efforts: { second: { "org/a": "low" } } },
    },
  });
  expect(defaults.effort({ provider: "constructor", model: "name" })).toBeUndefined();
  await other.load([]);
  expect(other.effort(saved)).toBe("low");
  await defaults.save("model", { provider: "missing", model: "oops" });
  const missing = await interactive([]);
  expect(missing.code).toBe(2);
  expect(missing.stderr).toContain('"missing"');
  expect(missing.stderr).toContain("defaults.json");
});

describe("event log", () => {
  function interactivePrompt() {
    const stdin = Object.assign(new EventEmitter(), { resume() {}, pause() {} });
    stdin.once("newListener", () => queueMicrotask(() => stdin.emit("data", "do it\r")));
    return { stdin, stdinIsTTY: true };
  }

  test.each(["SIGTERM", "SIGHUP"] as const)(
    "%s drains the interactive turn before closing its log",
    async (signal) => {
      const signals = new FakeSignals();
      const provider: Provider = {
        async *stream(_req, abort) {
          signals.send(signal);
          await Bun.sleep(10);
          abort.throwIfAborted();
          yield* [];
        },
      };
      const r = await cli(["--config", configFile], provider, { ...interactivePrompt(), signals });
      expect(r.code).toBe(signal === "SIGTERM" ? 143 : 129);
      const records = parseLog(await onlyLog());
      expect(records.at(-2)?.type).toBe("turn_end");
      expect(records.at(-1)).toMatchObject({ type: "agent_end", data: { kind: "cancelled" } });
      expect(r.stderr).toBe("");
    },
  );

  test("interactive recording failures appear once on screen and leave stderr alone", async () => {
    const input = interactivePrompt();
    const screen = new TestScreen(100, 24);
    const stdout = Object.assign(new MemoryStream(), {
      columns: 100,
      rows: 24,
      write: (chunk: string) => screen.write(chunk),
    });
    const r = await cli(
      ["--config", configFile],
      () => {
        setImmediate(() => input.stdin.emit("data", "/exit\r"));
        return { chunks: ["still running"], reply: text("still running") };
      },
      { ...input, stdout, env: { SIFT_TEST_KEY: KEY, XDG_STATE_HOME: configFile } },
    );
    const lines = await screen.lines();
    expect(lines.filter((line) => line.includes("could not write event log"))).toHaveLength(1);
    expect(lines.join("\n")).toContain("still running");
    expect(r.stderr).toBe("");
  });
  async function onlyLog() {
    const runs = path.join(base, "sift", "runs");
    const dirs = readdirSync(runs);
    expect(dirs).toHaveLength(1);
    expect(dirs[0]).toMatch(/^\d{8}-\d{6}-\d{3}-[0-9a-f]{12}$/);
    return Bun.file(path.join(runs, String(dirs[0]), "events.jsonl")).text();
  }

  test("one interactive file spans prompts and survives a clear", async () => {
    const result = await cli(
      ["--config", configFile],
      [{ reply: text("first") }, { reply: text("second") }],
      {
        stdinIsTTY: true,
        runInteractive: async ({ session }) => {
          await session.submit("one");
          session.clear();
          await session.submit("two");
          return 0;
        },
      },
    );
    expect(result.code).toBe(0);
    const records = parseLog(await onlyLog());
    expect(records.filter((r) => r.type === "run_start")).toHaveLength(1);
    expect(
      records.filter((r) => r.type === "message_end").map((r) => r.data.message.content),
    ).toEqual(["first", "second"]);
    expect(records.map((r) => r.seq)).toEqual(records.map((_, i) => i + 1));
  });

  test.each([
    [{ maxTurns: 2 }, "turn_limit", "Stopped: turn limit reached (2 turns)."],
    [{ maxRunTokens: 1500 }, "token_limit", "Stopped: run token limit reached (1,500 tokens)."],
  ] as const)(
    "each interactive prompt gets its own limit, shown and logged: %j",
    async (limit, kind, message) => {
      await writeConfig(limit);
      const result = await cli(
        ["--config", configFile],
        (i) => ({
          reply: calls(toolCall(`c${i}`, "glob", { pattern: "*.nope" })),
          usage: callUsage({ inputTokens: 900, outputTokens: 100 }),
        }),
        {
          stdinIsTTY: true,
          runInteractive: async ({ session }) => {
            for (const prompt of ["one", "two"]) {
              const end = await session.submit(prompt);
              expect(describeTurnEnd(end, (s) => s, session)?.text).toBe(message);
            }
            return 0;
          },
        },
      );
      expect(result.provider?.requests).toHaveLength(4);
      const ends = parseLog(await onlyLog()).flatMap((r) =>
        r.type === "agent_end" ? [r.data.kind] : [],
      );
      expect(ends).toEqual([kind, kind]);
    },
  );

  test("tool output is redacted on disk without changing the model's history", async () => {
    await writeFile(path.join(root, "key.txt"), KEY);
    const result = await run([
      { reply: calls(toolCall("r", "read_file", { path: "key.txt" })) },
      { reply: text("ok") },
    ]);
    expect(result.provider?.requests[1]?.messages.at(-1)?.content).toContain(KEY);
    const log = await onlyLog();
    expect(log).not.toContain(KEY);
    expect(log).toContain("[redacted]");
    expect(parseLog(log)[0]).toMatchObject({
      type: "run_start",
      data: { messages: result.provider?.requests[0]?.messages },
    });
    expect(log).toContain('"type":"tool_end"');
  });

  test("a recording failure warns once and changes only a successful exit", async () => {
    const extra = { env: { SIFT_TEST_KEY: KEY, XDG_STATE_HOME: configFile } };
    const success = await run(undefined, [], extra);
    expect(success.stdout).toBe("ok\n");
    expect(success.code).toBe(6);
    expect(success.stderr.trim().split("\n")).toHaveLength(1);
    expect(success.stderr).toContain("log");
    const limited = await run([{ reply: text("partial"), finishReason: "length" }], [], extra);
    expect(limited.code).toBe(4);
    expect(limited.stdout).toBe("partial\n");
  });
});
