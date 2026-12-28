import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { LocalExecutor } from "../exec/local";
import { APIError } from "../provider/errors";
import { calls, type Script, ScriptedProvider, text, toolCall } from "../provider/scripted";
import type { Message, Provider, ProviderEvent, Usage } from "../provider/types";
import { callUsage, UNKNOWN_USAGE } from "../provider/types";
import { ToolError } from "../tools/errors";
import { createTools } from "../tools/index";
import { ReadTracker } from "../tools/read_tracker";
import { createRegistry, defineTool, type Tool, type ToolContext } from "../tools/registry";
import { resolveRipgrep } from "../tools/ripgrep";
import { Workspace } from "../tools/workspace";
import type { AgentEvent, RunResult } from "./events";
import {
  filteredResult,
  INTERRUPTED,
  internalErrorResult,
  DEFAULT_MAX_TURNS,
  NOT_RUN,
  type RunOptions,
  runAgent,
  truncatedResult,
} from "./loop";

const SYSTEM: Message = { role: "system", content: "You are a test agent." };
const USER: Message = { role: "user", content: "Do the task." };
const START: readonly Message[] = [SYSTEM, USER];

let tmp: string;
let ctx: Omit<ToolContext, "signal">;

beforeEach(async () => {
  tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-loop-")));
  ctx = { ws: new Workspace(tmp), reads: new ReadTracker() };
  log.length = 0;
  gates.clear();
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

interface Gate {
  readonly promise: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

function usage(inputTokens: number, outputTokens: number, cacheReadTokens = 0): Usage {
  return callUsage({ inputTokens, outputTokens, cacheReadTokens });
}

function toolMsg(id: string, content: string): Message {
  return { role: "tool", tool_call_id: id, content };
}

const Args = z.object({ v: z.string() });

const log: string[] = [];
const gates = new Map<string, Gate>();

function gateFor(v: string): Gate {
  let g = gates.get(v);
  if (!g) {
    g = gate();
    gates.set(v, g);
  }
  return g;
}

const echo = defineTool({
  name: "echo",
  description: "returns its argument",
  args: Args,
  parallel: true,
  execute: async (_ctx, args) => `echo:${args.v}`,
});

const read = defineTool({
  name: "read",
  description: "parallel tool that waits for its gate",
  args: Args,
  parallel: true,
  execute: async (_ctx, args) => {
    log.push(`start read ${args.v}`);
    await gateFor(args.v).promise;
    log.push(`end read ${args.v}`);
    return `read:${args.v}`;
  },
});

const write = defineTool({
  name: "write",
  description: "exclusive tool that waits for its gate",
  args: Args,
  execute: async (_ctx, args) => {
    log.push(`start write ${args.v}`);
    await gateFor(args.v).promise;
    log.push(`end write ${args.v}`);
    return `write:${args.v}`;
  },
});

const fails = defineTool({
  name: "fails",
  description: "throws a ToolError",
  args: Args,
  parallel: true,
  execute: async () => {
    throw new ToolError("fails: expected failure");
  },
});

const crash = defineTool({
  name: "crash",
  description: "throws a non-ToolError",
  args: Args,
  parallel: true,
  execute: async (_ctx, args) => {
    throw new TypeError(`real bug ${args.v}`);
  },
});

const waitAbort = defineTool({
  name: "wait_abort",
  description: "exclusive tool that runs until the signal aborts, then rethrows its reason",
  args: Args,
  execute: async (ctx) => {
    log.push("start wait_abort");
    const signal = ctx.signal as AbortSignal;
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    throw signal.reason;
  },
});

const waitAbortShared = defineTool({
  name: "wait_abort_shared",
  description: "parallel tool that runs until the signal aborts, then rethrows its reason",
  args: Args,
  parallel: true,
  execute: async (ctx) => {
    const signal = ctx.signal as AbortSignal;
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    throw signal.reason;
  },
});

const sawSignal = defineTool({
  name: "saw_signal",
  description: "reports whether ctx.signal is the run signal",
  args: Args,
  parallel: true,
  execute: async (ctx) => (ctx.signal ? `signal:${ctx.signal.aborted}` : "no signal"),
});

const fakeTools: Tool[] = [echo, read, write, fails, crash, waitAbort, waitAbortShared, sawSignal];
const registry = createRegistry(fakeTools);

interface Run {
  readonly result: RunResult;
  readonly events: AgentEvent[];
  readonly provider: ScriptedProvider;
}

async function run(script: Script, extra: Partial<RunOptions> = {}): Promise<Run> {
  const provider = new ScriptedProvider(script);
  const events: AgentEvent[] = [];
  const result = await runAgent({
    provider,
    registry,
    ctx,
    messages: START,
    emit: (e) => events.push(e),
    ...extra,
  });
  return { result, events, provider };
}

function bufferedProvider(streamEvents: readonly ProviderEvent[], onClose?: () => void): Provider {
  return {
    async *stream() {
      try {
        for (const event of streamEvents) yield event;
      } finally {
        onClose?.();
      }
    },
  };
}

function types(events: readonly AgentEvent[]): string[] {
  return events.map((e) => e.type);
}

function toolEnds(events: readonly AgentEvent[]) {
  return events.flatMap((e) =>
    e.type === "tool_end" ? [{ callId: e.callId, content: e.content, error: e.error }] : [],
  );
}

function expectOneResultPerCall(messages: readonly Message[]): void {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as Message;
    if (m.role !== "assistant" || !m.tool_calls?.length) continue;
    const ids = m.tool_calls.map((c) => c.id);
    const following = messages.slice(i + 1, i + 1 + ids.length);
    expect(following.map((f) => (f.role === "tool" ? f.tool_call_id : `<${f.role}>`))).toEqual(ids);
    const next = messages[i + 1 + ids.length];
    expect(next?.role).not.toBe("tool");
  }
}

describe("runAgent: acceptance", () => {
  test("a multi-step task with the real tools: list, search, read, edit, answer", async () => {
    await mkdir(path.join(tmp, "src"));
    await Bun.write(path.join(tmp, "src", "greet.ts"), 'export const greeting = "helo";\n');
    await Bun.write(path.join(tmp, "README.md"), "# demo\n");

    const tools = createTools({ rgPath: resolveRipgrep(), executor: new LocalExecutor() });
    const realRegistry = createRegistry(tools);
    const script: Script = [
      { reply: calls(toolCall("c1", "bash", { command: "ls src" })), usage: usage(100, 10) },
      {
        reply: calls(toolCall("c2", "grep", { pattern: "greeting" })),
        usage: usage(150, 12, 100),
      },
      {
        reply: calls(toolCall("c3", "read_file", { path: "src/greet.ts" })),
        usage: usage(200, 9, 150),
      },
      {
        reply: calls(
          toolCall("c4", "edit_file", {
            path: "src/greet.ts",
            old_string: '"helo"',
            new_string: '"hello"',
          }),
        ),
        usage: usage(260, 20, 200),
      },
      {
        chunks: ["Fixed ", "the typo."],
        reply: text("Fixed the typo."),
        usage: usage(300, 5, 260),
      },
    ];
    const provider = new ScriptedProvider(script);
    const events: AgentEvent[] = [];
    const result = await runAgent({
      provider,
      registry: realRegistry,
      ctx,
      messages: START,
      emit: (e) => events.push(e),
    });

    expect(result.kind).toBe("done");
    expect(await Bun.file(path.join(tmp, "src", "greet.ts")).text()).toBe(
      'export const greeting = "hello";\n',
    );
    expect(result.usage).toEqual({ ...usage(1010, 56, 710), calls: 5 });

    const m = result.messages;
    expect(m.length).toBe(2 + 4 * 2 + 1);
    expect(m.slice(0, 2)).toEqual([SYSTEM, USER]);
    expect(m[3]).toEqual(toolMsg("c1", "greet.ts\n[exit code 0]"));
    expect(m[5]).toEqual(toolMsg("c2", "src/greet.ts"));
    expect((m[7] as { content: string }).content).toContain('1\texport const greeting = "helo";');
    expect((m[9] as { content: string }).content).not.toMatch(/^error:/);
    expect(m[10]).toEqual(text("Fixed the typo."));
    expectOneResultPerCall(m);

    expect(provider.requests.length).toBe(5);
    for (const req of provider.requests) {
      expect(req.tools).toEqual(realRegistry.definitions);
    }
    expect(provider.requests.map((r) => r.messages.length)).toEqual([2, 4, 6, 8, 10]);
    provider.requests.forEach((req) => {
      expect(req.messages).toEqual(m.slice(0, req.messages.length));
    });

    expect(types(events)).toEqual([
      "agent_start",
      ...[1, 2, 3, 4].flatMap(() => [
        "turn_start",
        "attempt_end",
        "message_end",
        "message_append",
        "tool_start",
        "tool_end",
        "message_append",
        "turn_end",
      ]),
      "turn_start",
      "text_delta",
      "text_delta",
      "attempt_end",
      "message_end",
      "message_append",
      "turn_end",
      "agent_end",
    ]);
  });
});

describe("runAgent: termination", () => {
  test("a reply without tool calls ends the run as done and is appended", async () => {
    const { result, events, provider } = await run([{ reply: text("all good") }]);
    expect(result.kind).toBe("done");
    expect(result.messages).toEqual([SYSTEM, USER, text("all good")]);
    expect(provider.requests.length).toBe(1);
    expect(types(events)).toEqual([
      "agent_start",
      "turn_start",
      "attempt_end",
      "message_end",
      "message_append",
      "turn_end",
      "agent_end",
    ]);
  });

  test("tool calls continue the run even when the finish reason is stop", async () => {
    const { result, provider } = await run([
      { reply: calls(toolCall("c1", "echo", { v: "x" })), finishReason: "stop" },
      { reply: text("done") },
    ]);
    expect(result.kind).toBe("done");
    expect(provider.requests.length).toBe(2);
    expect(result.messages[3]).toEqual(toolMsg("c1", "echo:x"));
  });

  test("a reply with both text and tool calls runs the calls and continues", async () => {
    const reply = { ...calls(toolCall("c1", "echo", { v: "x" })), content: "Let me check." };
    const { result } = await run([{ reply }, { reply: text("done") }]);
    expect(result.kind).toBe("done");
    expect(result.messages).toEqual([SYSTEM, USER, reply, toolMsg("c1", "echo:x"), text("done")]);
  });

  test("a length stop with tool calls runs none of them and answers each with the truncation error", async () => {
    const reply = calls(toolCall("c1", "write", { v: "a" }), toolCall("c2", "echo", { v: "b" }));
    const { result, events, provider } = await run([
      { reply, finishReason: "length" },
      { reply: text("retrying later") },
    ]);
    expect(log).toEqual([]);
    expect(result.kind).toBe("done");
    expect(provider.requests.length).toBe(2);
    expect(result.messages.slice(2, 5)).toEqual([
      reply,
      toolMsg("c1", truncatedResult("write")),
      toolMsg("c2", truncatedResult("echo")),
    ]);
    expect(truncatedResult("write")).toBe(
      "error: write: not run: the reply reached the output token limit, so the arguments may be cut off; retry with smaller arguments",
    );
    expect(toolEnds(events)).toEqual([
      { callId: "c1", content: truncatedResult("write"), error: "truncated" },
      { callId: "c2", content: truncatedResult("echo"), error: "truncated" },
    ]);
  });

  test("a length stop without tool calls ends the run as output_limit and keeps the text", async () => {
    const { result, provider } = await run([
      { reply: text("a long answer that was cu"), finishReason: "length" },
    ]);
    expect(result.kind).toBe("output_limit");
    expect(result.messages).toEqual([SYSTEM, USER, text("a long answer that was cu")]);
    expect(provider.requests.length).toBe(1);
  });

  test("a content_filter stop without tool calls ends the run as error/content_filter and keeps the text", async () => {
    const { result, provider } = await run([
      { reply: text("partial answer"), finishReason: "content_filter" },
    ]);
    expect(result).toMatchObject({ kind: "error", reason: "content_filter" });
    expect(result.messages).toEqual([SYSTEM, USER, text("partial answer")]);
    expect(provider.requests.length).toBe(1);
  });

  test("a content_filter stop with no text appends nothing and is not empty_reply", async () => {
    const { result } = await run([{ reply: text(""), finishReason: "content_filter" }]);
    expect(result).toMatchObject({ kind: "error", reason: "content_filter" });
    expect(result.messages).toEqual([SYSTEM, USER]);
  });

  test("a content_filter stop with tool calls runs none of them, answers each, and ends the run", async () => {
    const reply = calls(toolCall("c1", "write", { v: "a" }), toolCall("c2", "echo", { v: "b" }));
    const { result, events, provider } = await run([
      { reply, finishReason: "content_filter" },
      { reply: text("never requested") },
    ]);
    expect(log).toEqual([]);
    expect(result).toMatchObject({ kind: "error", reason: "content_filter" });
    expect(provider.requests.length).toBe(1);
    expect(result.messages.slice(2)).toEqual([
      reply,
      toolMsg("c1", filteredResult("write")),
      toolMsg("c2", filteredResult("echo")),
    ]);
    expect(filteredResult("write")).toBe(
      "error: write: not run: the provider's content filter stopped the reply",
    );
    expect(toolEnds(events)).toEqual([
      { callId: "c1", content: filteredResult("write"), error: "not_run" },
      { callId: "c2", content: filteredResult("echo"), error: "not_run" },
    ]);
    expect(types(events).slice(-2)).toEqual(["turn_end", "agent_end"]);
  });

  test("an empty reply ends the run as error/empty_reply and appends nothing", async () => {
    for (const reply of [text(""), { role: "assistant", content: null } as const]) {
      const { result, events } = await run([{ reply }]);
      expect(result).toMatchObject({ kind: "error", reason: "empty_reply" });
      expect(result.messages).toEqual([SYSTEM, USER]);
      expect(types(events)).toEqual([
        "agent_start",
        "turn_start",
        "attempt_end",
        "message_end",
        "turn_end",
        "agent_end",
      ]);
    }
  });

  test("a whitespace-only reply is an empty reply", async () => {
    const { result } = await run([{ reply: text(" \n\t") }]);
    expect(result).toMatchObject({ kind: "error", reason: "empty_reply" });
    expect(result.messages).toEqual([SYSTEM, USER]);
  });

  test("a length stop with no text and no calls is output_limit, not empty_reply, and appends nothing", async () => {
    for (const reply of [text(""), text("  "), { role: "assistant", content: null } as const]) {
      const { result } = await run([{ reply, finishReason: "length" }]);
      expect(result.kind).toBe("output_limit");
      expect(result.messages).toEqual([SYSTEM, USER]);
    }
  });

  test("an empty tool_calls array is dropped from the reply before it is appended and reported", async () => {
    const { result, events } = await run([
      { reply: { role: "assistant", content: "done", tool_calls: [] } },
    ]);
    expect(result.kind).toBe("done");
    expect(result.messages[2]).toEqual(text("done"));
    expect("tool_calls" in (result.messages[2] as object)).toBe(false);
    const end = events.find((e) => e.type === "message_end");
    expect("tool_calls" in (end as { message: object }).message).toBe(false);
  });

  test("an empty tool_calls array with no text is an empty reply", async () => {
    const { result } = await run([{ reply: { role: "assistant", content: null, tool_calls: [] } }]);
    expect(result).toMatchObject({ kind: "error", reason: "empty_reply" });
    expect(result.messages).toEqual([SYSTEM, USER]);
  });

  test(`the run stops with turn_limit after ${DEFAULT_MAX_TURNS} model calls, with the last calls answered`, async () => {
    expect(DEFAULT_MAX_TURNS).toBe(200);
    const { result, events, provider } = await run((i) => ({
      reply: calls(toolCall(`c${i}`, "echo", { v: String(i) })),
    }));
    expect(result.kind).toBe("turn_limit");
    expect(provider.requests.length).toBe(DEFAULT_MAX_TURNS);
    expect(result.messages.length).toBe(2 + DEFAULT_MAX_TURNS * 2);
    expect(result.messages.at(-1)).toEqual(
      toolMsg(`c${DEFAULT_MAX_TURNS - 1}`, `echo:${DEFAULT_MAX_TURNS - 1}`),
    );
    expectOneResultPerCall(result.messages);
    const turns = events.flatMap((e) => (e.type === "turn_start" ? [e.turn] : []));
    expect(turns).toEqual(Array.from({ length: DEFAULT_MAX_TURNS }, (_, i) => i + 1));
  });

  test("the token limit stops the run before the next call, counting cached input and answering every call", async () => {
    const script: Script = (i) => ({
      reply: calls(toolCall(`c${i}`, "echo", { v: "x" })),
      usage: usage(90, 10, 80),
    });
    const at = async (maxRunTokens: number) => {
      const provider = new ScriptedProvider(script);
      const result = await runAgent({
        provider,
        registry,
        ctx,
        messages: START,
        emit: () => {},
        maxRunTokens,
      });
      expect(result.kind).toBe("token_limit");
      expectOneResultPerCall(result.messages);
      return provider.requests.length;
    };
    expect(await at(200)).toBe(2);
    expect(await at(201)).toBe(3);
  });

  test("calls without usage never reach the token limit, so the turn limit stops the run", async () => {
    const provider = new ScriptedProvider((i) => ({
      reply: calls(toolCall(`c${i}`, "echo", { v: "x" })),
    }));
    const result = await runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      emit: () => {},
      maxRunTokens: 1,
    });
    expect(result.kind).toBe("turn_limit");
  });

  test("the run stops as done on the last allowed turn when that reply has no calls", async () => {
    const { result, provider } = await run((i) =>
      i === DEFAULT_MAX_TURNS - 1
        ? { reply: text("finished just in time") }
        : { reply: calls(toolCall(`c${i}`, "echo", { v: "x" })) },
    );
    expect(result.kind).toBe("done");
    expect(provider.requests.length).toBe(DEFAULT_MAX_TURNS);
  });
});

describe("runAgent: tool results", () => {
  test("every call gets exactly one result in call order, whatever the outcome", async () => {
    const reply = calls(
      toolCall("c1", "echo", { v: "a" }),
      toolCall("c2", "fails", { v: "b" }),
      toolCall("c3", "echo", "{not json"),
      toolCall("c4", "echo", { wrong: 1 }),
      toolCall("c5", "nope", { v: "e" }),
      toolCall("c6", "echo", { v: "f" }),
    );
    const { result, events } = await run([{ reply }, { reply: text("ok") }]);
    expect(result.kind).toBe("done");
    expectOneResultPerCall(result.messages);
    const ends = toolEnds(events).sort((a, b) => a.callId.localeCompare(b.callId));
    expect(ends.map((e) => e.callId)).toEqual(["c1", "c2", "c3", "c4", "c5", "c6"]);
    expect(ends.map((e) => e.error)).toEqual([
      undefined,
      "tool_error",
      "invalid_args",
      "invalid_args",
      "unknown_tool",
      undefined,
    ]);
    expect(result.messages[3]).toEqual(toolMsg("c1", "echo:a"));
    expect(result.messages[4]).toEqual(toolMsg("c2", "error: fails: expected failure"));
    expect(result.messages[5]).toEqual(toolMsg("c3", "error: echo: arguments are not valid JSON"));
    expect((result.messages[6] as { content: string }).content).toStartWith(
      "error: echo: invalid arguments\n",
    );
    expect((result.messages[7] as { content: string }).content).toStartWith(
      "error: unknown tool nope; available tools: ",
    );
    expect(result.messages[8]).toEqual(toolMsg("c6", "echo:f"));
  });

  test("tool_start carries the raw arguments string and the call name", async () => {
    const { events } = await run([
      { reply: calls(toolCall("c1", "echo", '{"v": "spaced"}')) },
      { reply: text("ok") },
    ]);
    const start = events.find((e) => e.type === "tool_start");
    expect(start).toEqual({
      type: "tool_start",
      agentId: "0",
      callId: "c1",
      name: "echo",
      args: '{"v": "spaced"}',
    });
  });

  test("ctx cannot carry its own signal; the run signal is the only one", async () => {
    const other = new AbortController();
    other.abort();
    const provider = new ScriptedProvider([
      { reply: calls(toolCall("c1", "saw_signal", { v: "" })) },
      { reply: text("ok") },
    ]);
    const result = await runAgent({
      provider,
      registry,
      // @ts-expect-error signal is not part of the ctx runAgent takes
      ctx: { ws: ctx.ws, reads: ctx.reads, signal: other.signal },
      messages: START,
      emit: () => {},
    });
    expect(result.messages[3]).toEqual(toolMsg("c1", "signal:false"));
  });

  test("tools get the run signal through ctx", async () => {
    const { result } = await run([
      { reply: calls(toolCall("c1", "saw_signal", { v: "" })) },
      { reply: text("ok") },
    ]);
    expect(result.messages[3]).toEqual(toolMsg("c1", "signal:false"));
  });

  test("a tool crash answers every call, waits for running siblings and ends the run as error/tool_crash", async () => {
    const reply = calls(
      toolCall("c1", "read", { v: "slow" }),
      toolCall("c2", "crash", { v: "" }),
      toolCall("c3", "write", { v: "w" }),
      toolCall("c4", "echo", { v: "late" }),
    );
    const provider = new ScriptedProvider([{ reply }, { reply: text("never") }]);
    const events: AgentEvent[] = [];
    const pending = runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      emit: (e) => events.push(e),
    });
    await settle();
    expect(log).toEqual(["start read slow"]);
    gateFor("slow").open();
    const result = await pending;

    expect(result).toMatchObject({ kind: "error", reason: "tool_crash" });
    expect((result as { cause: unknown }).cause).toBeInstanceOf(TypeError);
    expect(provider.requests.length).toBe(1);
    expect(log).toEqual(["start read slow", "end read slow"]);
    expect(result.messages.slice(2)).toEqual([
      reply,
      toolMsg("c1", "read:slow"),
      toolMsg("c2", internalErrorResult("crash")),
      toolMsg("c3", NOT_RUN),
      toolMsg("c4", NOT_RUN),
    ]);
    expect(internalErrorResult("crash")).toBe("error: crash: internal error");
    expect(toolEnds(events).map((e) => [e.callId, e.error])).toEqual([
      ["c2", "internal"],
      ["c1", undefined],
      ["c3", "not_run"],
      ["c4", "not_run"],
    ]);
  });
  test("with several crashes, the cause is the first crash", async () => {
    const reply = calls(
      toolCall("c1", "crash", { v: "first" }),
      toolCall("c2", "crash", { v: "second" }),
    );
    const { result } = await run([{ reply }]);
    expect(result).toMatchObject({ kind: "error", reason: "tool_crash" });
    expect(((result as { cause: unknown }).cause as Error).message).toBe("real bug first");
    expect(result.messages.slice(3)).toEqual([
      toolMsg("c1", internalErrorResult("crash")),
      toolMsg("c2", internalErrorResult("crash")),
    ]);
  });
});

describe("runAgent: crash and cancel together", () => {
  test("a cancel while a crash waits for its siblings still ends the run as tool_crash", async () => {
    const controller = new AbortController();
    const reply = calls(
      toolCall("c1", "crash", { v: "" }),
      toolCall("c2", "read", { v: "slow" }),
      toolCall("c3", "write", { v: "w" }),
    );
    const provider = new ScriptedProvider([{ reply }]);
    const pending = runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      signal: controller.signal,
      emit: () => {},
    });
    await settle();
    expect(log).toEqual(["start read slow"]);
    controller.abort();
    gateFor("slow").open();
    const result = await pending;
    expect(result).toMatchObject({ kind: "error", reason: "tool_crash" });
    expect(result.messages.slice(3)).toEqual([
      toolMsg("c1", internalErrorResult("crash")),
      toolMsg("c2", "read:slow"),
      toolMsg("c3", NOT_RUN),
    ]);
  });

  test("a cancel interrupting a running sibling after a crash still ends the run as tool_crash", async () => {
    const controller = new AbortController();
    const reply = calls(
      toolCall("c1", "crash", { v: "" }),
      toolCall("c2", "wait_abort_shared", { v: "" }),
    );
    const provider = new ScriptedProvider([{ reply }]);
    const pending = runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      signal: controller.signal,
      emit: () => {},
    });
    await settle();
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({ kind: "error", reason: "tool_crash" });
    expect(result.messages.slice(3)).toEqual([
      toolMsg("c1", internalErrorResult("crash")),
      toolMsg("c2", INTERRUPTED),
    ]);
  });
});

describe("runAgent: emit errors", () => {
  test("a throwing emit on text_delta is not misclassified as a provider error", async () => {
    const bug = new Error("renderer bug");
    await expect(
      run([{ chunks: ["hi"], reply: text("hi") }], {
        emit: (e) => {
          if (e.type === "text_delta") throw bug;
        },
      }),
    ).rejects.toBe(bug);
  });

  test("a throwing emit on tool_end waits for in-flight parallel siblings before rejecting", async () => {
    const bug = new Error("renderer bug");
    const reply = calls(toolCall("c1", "read", { v: "slow" }), toolCall("c2", "echo", { v: "x" }));

    let settled = false;
    let caught: unknown;
    const done = run([{ reply }, { reply: text("never") }], {
      emit: (e) => {
        if (e.type === "tool_end" && e.callId === "c2") throw bug;
      },
    }).then(
      () => {
        settled = true;
      },
      (err) => {
        settled = true;
        caught = err;
      },
    );

    await settle();
    expect(log).toContain("start read slow");
    expect(settled).toBe(false);

    gateFor("slow").open();
    await done;
    expect(caught).toBe(bug);
    expect(log).toContain("end read slow");
  });

  test("a throwing emit on tool_end skips calls still waiting for the lock", async () => {
    const bug = new Error("renderer bug");
    const reply = calls(toolCall("c1", "echo", { v: "a" }), toolCall("c2", "write", { v: "b" }));
    const provider = new ScriptedProvider([{ reply }, { reply: text("never") }]);

    await expect(
      runAgent({
        provider,
        registry,
        ctx,
        messages: START,
        emit: (e) => {
          if (e.type === "tool_end" && e.callId === "c1") throw bug;
        },
      }),
    ).rejects.toBe(bug);
    expect(log).not.toContain("start write b");
    expect(provider.requests.length).toBe(1);
  });
});

describe("runAgent: parallel execution", () => {
  test("parallel calls overlap", async () => {
    const reply = calls(
      toolCall("c1", "read", { v: "a" }),
      toolCall("c2", "read", { v: "b" }),
      toolCall("c3", "read", { v: "c" }),
    );
    const pending = run([{ reply }, { reply: text("ok") }]);
    await settle();
    expect(log).toEqual(["start read a", "start read b", "start read c"]);
    gateFor("c").open();
    await settle();
    gateFor("a").open();
    await settle();
    gateFor("b").open();
    const { result } = await pending;
    expect(log).toEqual([
      "start read a",
      "start read b",
      "start read c",
      "end read c",
      "end read a",
      "end read b",
    ]);
    expect(result.messages.slice(3, 6)).toEqual([
      toolMsg("c1", "read:a"),
      toolMsg("c2", "read:b"),
      toolMsg("c3", "read:c"),
    ]);
  });

  test("an exclusive call waits for every earlier call and blocks every later one", async () => {
    const reply = calls(
      toolCall("c1", "read", { v: "a" }),
      toolCall("c2", "read", { v: "b" }),
      toolCall("c3", "write", { v: "w" }),
      toolCall("c4", "read", { v: "d" }),
      toolCall("c5", "write", { v: "x" }),
    );
    const pending = run([{ reply }, { reply: text("ok") }]);
    await settle();
    expect(log).toEqual(["start read a", "start read b"]);
    gateFor("a").open();
    await settle();
    expect(log).toEqual(["start read a", "start read b", "end read a"]);
    gateFor("b").open();
    await settle();
    expect(log.slice(3)).toEqual(["end read b", "start write w"]);
    gateFor("w").open();
    await settle();
    expect(log.slice(5)).toEqual(["end write w", "start read d"]);
    gateFor("d").open();
    await settle();
    expect(log.slice(7)).toEqual(["end read d", "start write x"]);
    gateFor("x").open();
    const { result } = await pending;
    expect(result.messages.slice(3, 8)).toEqual([
      toolMsg("c1", "read:a"),
      toolMsg("c2", "read:b"),
      toolMsg("c3", "write:w"),
      toolMsg("c4", "read:d"),
      toolMsg("c5", "write:x"),
    ]);
  });

  test("unknown tools run alone", async () => {
    const reply = calls(
      toolCall("c1", "read", { v: "a" }),
      toolCall("c2", "nope", { v: "" }),
      toolCall("c3", "read", { v: "b" }),
    );
    const pending = run([{ reply }, { reply: text("ok") }]);
    await settle();
    expect(log).toEqual(["start read a"]);
    gateFor("a").open();
    await settle();
    expect(log).toEqual(["start read a", "end read a", "start read b"]);
    gateFor("b").open();
    const { result } = await pending;
    expectOneResultPerCall(result.messages);
  });
});

describe("runAgent: cancel", () => {
  test("cancel mid-stream keeps the delivered text and drops the unfinished reply", async () => {
    const controller = new AbortController();
    const events: AgentEvent[] = [];
    const { result } = await run(
      [{ chunks: ["Hel", "lo"], hang: true }, { reply: text("never") }],
      {
        signal: controller.signal,
        emit: (e) => {
          events.push(e);
          if (e.type === "text_delta" && e.text === "lo") controller.abort();
        },
      },
    );
    expect(result.kind).toBe("cancelled");
    expect(result.messages).toEqual([SYSTEM, USER, { role: "assistant", content: "Hello" }]);
    expect(types(events)).toEqual([
      "agent_start",
      "turn_start",
      "text_delta",
      "text_delta",
      "message_append",
      "turn_end",
      "agent_end",
    ]);
  });

  test("cancel mid-stream before any text appends nothing", async () => {
    const controller = new AbortController();
    const provider = new ScriptedProvider([{ hang: true }]);
    const events: AgentEvent[] = [];
    const pending = runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      signal: controller.signal,
      emit: (e) => events.push(e),
    });
    await settle();
    controller.abort();
    const result = await pending;
    expect(result.kind).toBe("cancelled");
    expect(result.messages).toEqual([SYSTEM, USER]);
  });

  test("cancel mid-stream wins over the error the provider throws", async () => {
    const controller = new AbortController();
    const provider = new ScriptedProvider([{ hang: true }]);
    const pending = runAgent({
      provider: {
        async *stream(req, signal) {
          try {
            yield* provider.stream(req, signal);
          } catch {
            throw new APIError("cancelled", "request aborted");
          }
        },
      },
      registry,
      ctx,
      messages: START,
      signal: controller.signal,
      emit: () => {},
    });
    await settle();
    controller.abort();
    expect((await pending).kind).toBe("cancelled");
  });

  test("cancel mid-tool: finished calls keep real results, running ones are interrupted, unreached ones are not run", async () => {
    const controller = new AbortController();
    const reply = calls(
      toolCall("c1", "echo", { v: "a" }),
      toolCall("c2", "read", { v: "slow" }),
      toolCall("c3", "wait_abort", { v: "" }),
      toolCall("c4", "echo", { v: "d" }),
    );
    const provider = new ScriptedProvider([{ reply }, { reply: text("never") }]);
    const events: AgentEvent[] = [];
    const pending = runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      signal: controller.signal,
      emit: (e) => events.push(e),
    });
    await settle();
    gateFor("slow").open();
    await settle();
    expect(log).toEqual(["start read slow", "end read slow", "start wait_abort"]);
    controller.abort();
    const result = await pending;

    expect(result.kind).toBe("cancelled");
    expect(provider.requests.length).toBe(1);
    expect(result.messages.slice(2)).toEqual([
      reply,
      toolMsg("c1", "echo:a"),
      toolMsg("c2", "read:slow"),
      toolMsg("c3", INTERRUPTED),
      toolMsg("c4", NOT_RUN),
    ]);
    expect(INTERRUPTED).toBe("[cancelled: interrupted while running]");
    expect(NOT_RUN).toBe("[cancelled: not run]");
    expect(toolEnds(events).map((e) => [e.callId, e.error])).toEqual([
      ["c1", undefined],
      ["c2", undefined],
      ["c3", "interrupted"],
      ["c4", "not_run"],
    ]);
  });

  test("a running tool that finishes normally after the abort keeps its real result", async () => {
    const controller = new AbortController();
    const reply = calls(toolCall("c1", "read", { v: "a" }), toolCall("c2", "write", { v: "w" }));
    const provider = new ScriptedProvider([{ reply }]);
    const pending = runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      signal: controller.signal,
      emit: () => {},
    });
    await settle();
    controller.abort();
    gateFor("a").open();
    const result = await pending;
    expect(result.kind).toBe("cancelled");
    expect(result.messages.slice(3)).toEqual([toolMsg("c1", "read:a"), toolMsg("c2", NOT_RUN)]);
    expect(log).toEqual(["start read a", "end read a"]);
  });

  test("cancel between turns makes no further model call and appends nothing", async () => {
    const controller = new AbortController();
    const { result, provider } = await run(
      [{ reply: calls(toolCall("c1", "echo", { v: "a" })) }, { reply: text("never") }],
      {
        signal: controller.signal,
        emit: (e) => {
          if (e.type === "turn_end") controller.abort();
        },
      },
    );
    expect(result.kind).toBe("cancelled");
    expect(provider.requests.length).toBe(1);
    expect(result.messages).toEqual([
      SYSTEM,
      USER,
      calls(toolCall("c1", "echo", { v: "a" })),
      toolMsg("c1", "echo:a"),
    ]);
  });

  test("an already aborted signal ends the run before any model call", async () => {
    const controller = new AbortController();
    controller.abort();
    const { result, events, provider } = await run([{ reply: text("never") }], {
      signal: controller.signal,
    });
    expect(result.kind).toBe("cancelled");
    expect(provider.requests.length).toBe(0);
    expect(types(events)).toEqual(["agent_start", "agent_end"]);
  });
  test("aborting during buffered events stops emitting, closes the stream and ends cancelled (not done)", async () => {
    const controller = new AbortController();
    const events: AgentEvent[] = [];
    let closed = false;
    const provider = bufferedProvider(
      [
        { type: "text_delta", text: "Hel" },
        { type: "text_delta", text: "lo" },
        { type: "done", message: text("Hello"), finishReason: "stop" },
        { type: "attempt_end", attempt: 1, durationMs: 9, usage: usage(10, 2) },
      ],
      () => {
        closed = true;
      },
    );

    const result = await runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      signal: controller.signal,
      emit: (e) => {
        events.push(e);
        if (e.type === "text_delta" && e.text === "Hel") controller.abort();
      },
    });

    expect(closed).toBe(true);
    expect(result.kind).toBe("cancelled");
    expect(result.usage).toEqual(usage(10, 2));
    expect(events.find((e) => e.type === "attempt_end")?.usage).toEqual(usage(10, 2));
    expect(result.messages).toEqual([SYSTEM, USER, text("Hel")]);
    expect(types(events)).toEqual([
      "agent_start",
      "turn_start",
      "text_delta",
      "attempt_end",
      "message_append",
      "turn_end",
      "agent_end",
    ]);
  });

  test("aborting before a buffered done with tool calls drops the calls", async () => {
    const controller = new AbortController();
    const events: AgentEvent[] = [];
    const reply = { ...calls(toolCall("c1", "echo", { v: "a" })), content: "Let me check" };
    const provider = bufferedProvider([
      { type: "text_delta", text: "Let me check" },
      { type: "done", message: reply, finishReason: "tool_calls" },
    ]);

    const result = await runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      signal: controller.signal,
      emit: (e) => {
        events.push(e);
        if (e.type === "text_delta") controller.abort();
      },
    });

    expect(result.kind).toBe("cancelled");
    expect(result.messages).toEqual([SYSTEM, USER, text("Let me check")]);
    expect(types(events)).toEqual([
      "agent_start",
      "turn_start",
      "text_delta",
      "message_append",
      "turn_end",
      "agent_end",
    ]);
  });

  test("aborting inside turn_start skips provider.stream and closes the turn", async () => {
    const controller = new AbortController();
    const events: AgentEvent[] = [];
    const { result, provider } = await run([{ reply: text("never") }], {
      signal: controller.signal,
      emit: (e) => {
        events.push(e);
        if (e.type === "turn_start") controller.abort();
      },
    });

    expect(result.kind).toBe("cancelled");
    expect(provider.requests.length).toBe(0);
    expect(result.usage).toMatchObject({ calls: 0, unknownCalls: 0 });
    expect(result.messages).toEqual([SYSTEM, USER]);
    expect(types(events)).toEqual(["agent_start", "turn_start", "turn_end", "agent_end"]);
  });

  test("cancel mid-stream after whitespace-only deltas appends nothing", async () => {
    const controller = new AbortController();
    const { result } = await run([{ chunks: [" ", "\n\t"], hang: true }], {
      signal: controller.signal,
      emit: (e) => {
        if (e.type === "text_delta" && e.text === "\n\t") controller.abort();
      },
    });

    expect(result.kind).toBe("cancelled");
    expect(result.messages).toEqual([SYSTEM, USER]);
  });
});

describe("runAgent: provider errors", () => {
  test("a provider error ends the run as error/provider with the cause and appends nothing", async () => {
    const err = new APIError("auth", "invalid api key", { status: 401 });
    const { result, events } = await run([{ chunks: ["par"], error: err }]);
    expect(result).toMatchObject({ kind: "error", reason: "provider" });
    expect((result as { cause: unknown }).cause).toBe(err);
    expect(result.messages).toEqual([SYSTEM, USER]);
    expect(types(events)).toEqual([
      "agent_start",
      "turn_start",
      "text_delta",
      "turn_end",
      "agent_end",
    ]);
  });

  test("a context_length error ends the run as context_limit and appends nothing", async () => {
    const err = new APIError("bad_request", "maximum context length exceeded", {
      status: 400,
      code: "context_length",
    });
    const { result, events } = await run([{ error: err }]);
    expect(result.kind).toBe("context_limit");
    expect(result.messages).toEqual([SYSTEM, USER]);
    expect(types(events).slice(-2)).toEqual(["turn_end", "agent_end"]);
  });

  test("another bad_request stays a provider error", async () => {
    const err = new APIError("bad_request", "invalid tools", {
      status: 400,
      code: "invalid_value",
    });
    const { result } = await run([{ error: err }]);
    expect(result).toMatchObject({ kind: "error", reason: "provider" });
  });

  test("a stream that ends without a final message is a provider error", async () => {
    const { result } = await run([{ chunks: ["half"] }]);
    expect(result).toMatchObject({ kind: "error", reason: "provider" });
    expect(result.messages).toEqual([SYSTEM, USER]);
  });

  test("the loop never retries a failed model call", async () => {
    const { provider } = await run([
      { error: new APIError("server", "boom", { status: 500 }) },
      { reply: text("never") },
    ]);
    expect(provider.requests.length).toBe(1);
  });
  test("a stream that yields done twice ends as error/provider and appends nothing", async () => {
    const events: AgentEvent[] = [];
    const provider = bufferedProvider([
      { type: "done", message: text("first"), finishReason: "stop" },
      { type: "done", message: text("second"), finishReason: "stop" },
    ]);

    const result = await runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      emit: (e) => events.push(e),
    });

    expect(result).toMatchObject({ kind: "error", reason: "provider" });
    expect(result.messages).toEqual([SYSTEM, USER]);
    expect(types(events)).not.toContain("message_end");
  });

  test("a stream that yields text_delta after done ends as error/provider", async () => {
    const events: AgentEvent[] = [];
    const provider = bufferedProvider([
      { type: "done", message: text("first"), finishReason: "stop" },
      { type: "text_delta", text: "stray" },
    ]);

    const result = await runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      emit: (e) => events.push(e),
    });

    expect(result).toMatchObject({ kind: "error", reason: "provider" });
    expect(result.messages).toEqual([SYSTEM, USER]);
    expect(events.filter((e) => e.type === "text_delta")).toEqual([]);
  });
});

describe("runAgent: events and ids", () => {
  test("every event carries the agent id, and the parent id when given", async () => {
    const script: Script = [
      { reply: calls(toolCall("c1", "echo", { v: "a" })) },
      { chunks: ["ok"], reply: text("ok") },
    ];
    const root = await run(script);
    expect(root.events.length).toBeGreaterThan(0);
    for (const e of root.events) {
      expect(e.agentId).toBe("0");
      expect("parentId" in e).toBe(false);
    }
    const child = await run(script, { agentId: "0.1", parentId: "0" });
    for (const e of child.events) {
      expect(e.agentId).toBe("0.1");
      expect(e.parentId).toBe("0");
    }
  });

  test("attempt_end and turn_end carry that call's usage; the result sums all calls", async () => {
    const { result, events } = await run([
      { reply: calls(toolCall("c1", "echo", { v: "a" })), usage: usage(10, 2, 0) },
      { reply: text("ok"), usage: usage(20, 3, 8), finishReason: "stop" },
    ]);
    expect(result.usage).toEqual({ ...usage(30, 5, 8), calls: 2 });
    const ends = events.flatMap((e) => (e.type === "turn_end" ? [[e.turn, e.usage]] : []));
    expect(ends).toEqual([
      [1, usage(10, 2, 0)],
      [2, usage(20, 3, 8)],
    ]);
    const msgEnds = events.flatMap((e) => (e.type === "message_end" ? [e] : []));
    expect(msgEnds.map((e) => e.finishReason)).toEqual(["tool_calls", "stop"]);
    expect(events.flatMap((e) => (e.type === "attempt_end" ? [e.usage] : []))).toEqual([
      usage(10, 2, 0),
      usage(20, 3, 8),
    ]);
    expect(msgEnds[1]?.message).toEqual(text("ok"));
  });

  test("a failed model call reports unknown usage on its turn_end", async () => {
    const { result, events } = await run([{ error: new Error("x") }]);
    expect(result.usage).toEqual(UNKNOWN_USAGE);
    const end = events.find((e) => e.type === "turn_end");
    expect(end).toMatchObject({ turn: 1, usage: UNKNOWN_USAGE });
  });

  test("a reply without an attempt_end keeps the reply and counts as unknown usage", async () => {
    const provider = bufferedProvider([
      { type: "done", message: text("ok"), finishReason: "stop" },
    ]);
    const result = await runAgent({ provider, registry, ctx, messages: START, emit: () => {} });
    expect(result.kind).toBe("done");
    expect(result.messages.at(-1)).toEqual(text("ok"));
    expect(result.usage).toEqual(UNKNOWN_USAGE);
  });

  const lost = new APIError("network", "connection lost");
  const seven = callUsage({ inputTokens: 7 });
  const dropped: ProviderEvent = {
    type: "attempt_end",
    attempt: 1,
    durationMs: 1,
    error: lost,
    usage: seven,
  };
  const silent: ProviderEvent = {
    type: "attempt_end",
    attempt: 2,
    durationMs: 1,
    error: lost,
    usage: UNKNOWN_USAGE,
  };
  const succeeded = (usage: Usage): ProviderEvent => ({
    type: "attempt_end",
    attempt: 2,
    durationMs: 1,
    usage,
  });
  const reply: ProviderEvent = {
    type: "done",
    message: text("ok"),
    finishReason: "stop",
  };
  const partial: Usage = {
    ...seven,
    unknownCalls: 1,
    reported: { ...seven.reported, inputTokens: "partial" },
  };
  test.each<[string, ProviderEvent[], RunResult["kind"], Usage]>([
    ["the retry succeeds", [dropped, reply, succeeded(UNKNOWN_USAGE)], "done", partial],
    ["the retry is cancelled", [dropped, silent], "cancelled", partial],
    [
      "a cancel discards the retry's reply",
      [dropped, reply, succeeded(UNKNOWN_USAGE)],
      "cancelled",
      partial,
    ],
    ["the retry fails", [dropped, silent], "error", partial],
    ["no retry was sent", [dropped], "cancelled", seven],
    ["the stream fails after a completed attempt", [reply, succeeded(seven)], "error", seven],
    [
      "only the first attempt was silent",
      [{ ...silent, attempt: 1 }, reply, succeeded(seven)],
      "done",
      seven,
    ],
  ])("usage is partial only when the last attempt is silent: %s", async (_, stream, kind, want) => {
    const controller = new AbortController();
    const events: AgentEvent[] = [];
    const provider: Provider = {
      async *stream() {
        yield* stream;
        if (kind !== "done") throw lost;
      },
    };
    const result = await runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      signal: controller.signal,
      emit: (e) => {
        events.push(e);
        if (kind === "cancelled" && e.type === "attempt_end") controller.abort();
      },
    });
    expect(result.kind).toBe(kind);
    expect(result.usage).toEqual(want);
    expect(events.find((e) => e.type === "turn_end")?.usage).toEqual(want);
  });

  test("agent_end carries the same result runAgent returns", async () => {
    const { result, events } = await run([{ reply: text("ok") }]);
    const end = events.at(-1);
    expect(end?.type).toBe("agent_end");
    expect((end as { result: RunResult }).result).toBe(result);
  });

  test("text deltas are forwarded one per chunk", async () => {
    const { events } = await run([{ chunks: ["a", "b", "c"], reply: text("abc") }]);
    expect(events.flatMap((e) => (e.type === "text_delta" ? [e.text] : []))).toEqual([
      "a",
      "b",
      "c",
    ]);
  });
});

describe("runAgent: history", () => {
  test("the caller's messages are never mutated", async () => {
    const input: Message[] = [SYSTEM, USER];
    const frozen = structuredClone(input);
    const provider = new ScriptedProvider([
      { reply: calls(toolCall("c1", "echo", { v: "a" })) },
      { reply: text("ok") },
    ]);
    const result = await runAgent({ provider, registry, ctx, messages: input, emit: () => {} });
    expect(input).toEqual(frozen);
    expect(input.length).toBe(2);
    expect(result.messages).not.toBe(input);
  });

  test("a request the provider keeps is not changed by later turns", async () => {
    const seen: { messages: readonly Message[]; length: number }[] = [];
    const inner = new ScriptedProvider([
      { reply: calls(toolCall("c1", "echo", { v: "a" })) },
      { reply: text("ok") },
    ]);
    await runAgent({
      provider: {
        stream(req, signal) {
          seen.push({ messages: req.messages, length: req.messages.length });
          return inner.stream(req, signal);
        },
      },
      registry,
      ctx,
      messages: START,
      emit: () => {},
    });
    expect(seen.map((s) => s.messages.length)).toEqual(seen.map((s) => s.length));
  });

  test("each request extends the previous one and sends the same tool definitions", async () => {
    const { result, provider } = await run([
      { reply: calls(toolCall("c1", "echo", { v: "a" }), toolCall("c2", "echo", { v: "b" })) },
      { reply: calls(toolCall("c3", "fails", { v: "c" })) },
      { reply: text("ok") },
    ]);
    const reqs = provider.requests;
    expect(reqs.length).toBe(3);
    for (let i = 1; i < reqs.length; i++) {
      const prev = reqs[i - 1]?.messages ?? [];
      expect(reqs[i]?.messages.slice(0, prev.length)).toEqual([...prev]);
      expect(reqs[i]?.tools).toEqual(registry.definitions);
    }
    expect(reqs[0]?.messages).toEqual([SYSTEM, USER]);
    expect(result.messages.slice(0, reqs[2]?.messages.length)).toEqual([
      ...(reqs[2]?.messages ?? []),
    ]);
  });
});

function toolTrace(events: readonly AgentEvent[]): string[] {
  return events.flatMap((e) =>
    e.type === "tool_start"
      ? [`start ${e.callId}`]
      : e.type === "tool_end"
        ? [`end ${e.callId}`]
        : [],
  );
}

describe("runAgent: tool event order", () => {
  test("tool_start is emitted when a call gets the lock, not when it is queued", async () => {
    const reply = calls(
      toolCall("c1", "read", { v: "a" }),
      toolCall("c2", "write", { v: "w" }),
      toolCall("c3", "read", { v: "b" }),
    );
    const provider = new ScriptedProvider([{ reply }, { reply: text("ok") }]);
    const events: AgentEvent[] = [];
    const pending = runAgent({
      provider,
      registry,
      ctx,
      messages: START,
      emit: (e) => events.push(e),
    });
    await settle();
    expect(toolTrace(events)).toEqual(["start c1"]);
    gateFor("a").open();
    await settle();
    expect(toolTrace(events)).toEqual(["start c1", "end c1", "start c2"]);
    gateFor("w").open();
    gateFor("b").open();
    const result = await pending;
    expect(result.kind).toBe("done");
    expect(toolTrace(events)).toEqual([
      "start c1",
      "end c1",
      "start c2",
      "end c2",
      "start c3",
      "end c3",
    ]);
  });

  test("a call refused by a cancel gets its tool_start right before its not_run tool_end", async () => {
    const controller = new AbortController();
    const reply = calls(
      toolCall("c1", "wait_abort", { v: "" }),
      toolCall("c2", "echo", { v: "x" }),
    );
    const events: AgentEvent[] = [];
    const pending = run([{ reply }], {
      signal: controller.signal,
      emit: (e) => events.push(e),
    });
    await settle();
    expect(toolTrace(events)).toEqual(["start c1"]);
    controller.abort();
    const { result } = await pending;
    expect(result.kind).toBe("cancelled");
    expect(toolTrace(events)).toEqual(["start c1", "end c1", "start c2", "end c2"]);
    expect(toolEnds(events).map((e) => e.error)).toEqual(["interrupted", "not_run"]);
  });

  test("length-truncated calls emit start/end pairs in call order", async () => {
    const reply = calls(toolCall("c1", "echo", { v: "a" }), toolCall("c2", "echo", { v: "b" }));
    const { events } = await run([{ reply, finishReason: "length" }, { reply: text("ok") }]);
    expect(toolTrace(events)).toEqual(["start c1", "end c1", "start c2", "end c2"]);
  });

  test(`a cancel during turn ${DEFAULT_MAX_TURNS}'s tools ends the run as cancelled, not turn_limit`, async () => {
    const controller = new AbortController();
    const last = DEFAULT_MAX_TURNS - 1;
    const pending = run(
      (i) => ({
        reply: calls(toolCall(`c${i}`, i === last ? "wait_abort" : "echo", { v: `${i}` })),
      }),
      { signal: controller.signal },
    );
    while (!log.includes("start wait_abort")) await new Promise((r) => setImmediate(r));
    controller.abort();
    const { result, provider } = await pending;
    expect(result.kind).toBe("cancelled");
    expect(provider.requests.length).toBe(DEFAULT_MAX_TURNS);
    expect(result.messages.at(-1)).toEqual(toolMsg(`c${last}`, INTERRUPTED));
  });
});
