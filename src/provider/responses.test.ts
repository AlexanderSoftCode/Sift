import { describe, expect, test } from "bun:test";
import os from "node:os";
import { z } from "zod";
import { runAgent } from "../agent/loop";
import { ReadTracker } from "../tools/read_tracker";
import { createRegistry, defineTool } from "../tools/registry";
import { Workspace } from "../tools/workspace";
import { APIError } from "./errors";
import { type FetchLike, type OpenAICompatOptions, OpenAICompatProvider } from "./openai";
import { ResponsesProvider } from "./responses";
import { MANAGE_USAGE_URL } from "./retry";
import type { Message, ModelRequest, ProviderEvent, ToolDefinition } from "./types";
import { callUsage, UNKNOWN_USAGE } from "./types";

const TOKEN = "eyJ-access-SECRET-0987654321";
const ORIGIN = "https://api.test/v1/responses#gpt-test";
const enc = new TextEncoder();

interface Call {
  readonly url: string;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
  readonly signal: AbortSignal;
}

type Reply = (call: Call) => Response;

const tracked = new WeakMap<Response, { cancelled: boolean }>();

function stream(signal: AbortSignal, parts: readonly string[]): Response {
  const queue = [...parts];
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      signal.addEventListener(
        "abort",
        () => {
          try {
            c.error(signal.reason);
          } catch {}
        },
        { once: true },
      );
    },
    async pull(c) {
      const part = queue.shift();
      if (part === undefined) {
        c.close();
        return;
      }
      if (part === "STALL") {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return;
      }
      c.enqueue(enc.encode(part));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  const res = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  tracked.set(res, state);
  return res;
}

function sse(parts: readonly string[]): Reply {
  return (call) => stream(call.signal, parts);
}

function error(status: number, body = "", headers: Record<string, string> = {}): Reply {
  return () => new Response(body, { status, headers });
}

function times(n: number, reply: Reply): Reply[] {
  return Array<Reply>(n).fill(reply);
}

let seq = 0;
function ev(obj: Record<string, unknown>): string {
  return `event: ${String(obj.type)}\ndata: ${JSON.stringify({ ...obj, sequence_number: seq++ })}\n\n`;
}

const USAGE = {
  input_tokens: 10,
  input_tokens_details: { cached_tokens: 4 },
  output_tokens: 3,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 13,
};

function completed(usage: unknown = USAGE): string {
  return ev({ type: "response.completed", response: { status: "completed", output: [], usage } });
}

function incomplete(reason: string | null): string {
  return ev({
    type: "response.incomplete",
    response: {
      status: "incomplete",
      incomplete_details: reason === null ? null : { reason },
      usage: USAGE,
    },
  });
}

function textDelta(delta: string): string {
  return ev({
    type: "response.output_text.delta",
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    delta,
    logprobs: [],
  });
}

function callAdded(index: number, id: string, callId: string, name: string): string {
  return ev({
    type: "response.output_item.added",
    output_index: index,
    item: {
      type: "function_call",
      id,
      call_id: callId,
      name,
      arguments: "",
      status: "in_progress",
    },
  });
}

function callDone(index: number, id: string, callId: string, name: string, args: string): string {
  return ev({
    type: "response.output_item.done",
    output_index: index,
    item: {
      type: "function_call",
      id,
      call_id: callId,
      name,
      arguments: args,
      status: "completed",
    },
  });
}

function argsDelta(id: string, delta: string): string {
  return ev({
    type: "response.function_call_arguments.delta",
    item_id: id,
    output_index: 0,
    delta,
  });
}

async function fixture(name: string): Promise<string> {
  return Bun.file(new URL(`./fixtures/${name}.sse`, import.meta.url)).text();
}

function pieces(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function setup(replies: Reply[], extra: Partial<OpenAICompatOptions> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const keyArgs: unknown[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const call: Call = {
      url,
      body: JSON.parse(init.body as string) as Record<string, unknown>,
      headers: new Headers(init.headers),
      signal: init.signal as AbortSignal,
    };
    calls.push(call);
    const reply = replies[calls.length - 1];
    if (!reply) throw new Error(`no reply for request ${calls.length}`);
    return reply(call);
  };
  const options: OpenAICompatOptions = {
    baseUrl: "https://api.test/v1/",
    model: "gpt-test",
    getApiKey: (opts) => {
      keyArgs.push(opts);
      return TOKEN;
    },
    fetch: fetchFn,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    now: () => 0,
    ...extra,
  };
  return { provider: new ResponsesProvider(options), options, calls, sleeps, keyArgs };
}

const REQ: ModelRequest = {
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ],
  tools: [],
};

async function run(
  provider: { stream(req: ModelRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> },
  req: ModelRequest = REQ,
): Promise<{ events: ProviderEvent[]; error?: APIError }> {
  const events: ProviderEvent[] = [];
  try {
    for await (const e of provider.stream(req, new AbortController().signal)) events.push(e);
    return { events };
  } catch (err) {
    if (!(err instanceof APIError)) throw err;
    return { events, error: err };
  }
}

function texts(events: readonly ProviderEvent[]): string[] {
  return events.flatMap((e) => (e.type === "text_delta" ? [e.text] : []));
}

function reasoning(events: readonly ProviderEvent[]): string[] {
  return events.flatMap((e) => (e.type === "reasoning_delta" ? [e.text] : []));
}

function final(events: readonly ProviderEvent[]) {
  const last = events.at(-2);
  if (last?.type !== "done") throw new Error("no done event");
  const end = events.at(-1);
  if (end?.type !== "attempt_end") throw new Error("no attempt_end");
  return { ...last, usage: end.usage };
}

const MSG_DONE = {
  type: "message",
  id: "msg_1",
  status: "completed",
  role: "assistant",
  phase: "final_answer",
  content: [{ type: "output_text", text: "The repo has 3 files.", annotations: [], logprobs: [] }],
};

const RS_DONE = {
  type: "reasoning",
  id: "rs_1",
  summary: [
    { type: "summary_text", text: "**Plan**\n\nList the files." },
    { type: "summary_text", text: "Then read the README." },
  ],
  encrypted_content: "gAAAA-full-ENCRYPTED",
};

const FC1 = {
  type: "function_call",
  id: "fc_1",
  call_id: "call_glob1",
  name: "glob",
  arguments: '{"pattern":"*"}',
  status: "completed",
};

const FC2 = {
  type: "function_call",
  id: "fc_2",
  call_id: "call_read1",
  name: "read_file",
  arguments: '{"path":"README.md"}',
  status: "completed",
};

describe("request body", () => {
  test("posts a stateless streaming response that asks for encrypted reasoning", async () => {
    const { provider, calls } = setup([sse([completed()])]);
    await run(provider);
    const [call] = calls;
    expect(call?.url).toBe("https://api.test/v1/responses");
    expect(call?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(call?.headers.get("content-type")).toBe("application/json");
    expect(call?.headers.get("accept")).toBe("text/event-stream");
    expect(call?.body).toEqual({
      model: "gpt-test",
      instructions: "sys",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      store: false,
      include: ["reasoning.encrypted_content"],
      stream: true,
    });
  });

  test("no system message means no instructions; several are joined", async () => {
    const { provider, calls } = setup([sse([completed()]), sse([completed()])]);
    await run(provider, { messages: [{ role: "user", content: "hi" }], tools: [] });
    await run(provider, {
      messages: [
        { role: "system", content: "a" },
        { role: "system", content: "b" },
        { role: "user", content: "hi" },
      ],
      tools: [],
    });
    expect("instructions" in (calls[0]?.body ?? {})).toBe(false);
    expect(calls[1]?.body.instructions).toBe("a\n\nb");
  });

  test("tools are flattened and parallel calls are allowed", async () => {
    const tool: ToolDefinition = {
      type: "function",
      function: {
        name: "glob",
        description: "find files",
        parameters: { type: "object", properties: { pattern: { type: "string" } } },
      },
    };
    const { provider, calls } = setup([sse([completed()])]);
    await run(provider, { ...REQ, tools: [tool] });
    expect(calls[0]?.body.tools).toEqual([
      {
        type: "function",
        name: "glob",
        description: "find files",
        parameters: { type: "object", properties: { pattern: { type: "string" } } },
      },
    ]);
    expect(calls[0]?.body.parallel_tool_calls).toBe(true);
    expect(Object.keys(calls[0]?.body ?? {})).toEqual([
      "model",
      "instructions",
      "input",
      "tools",
      "parallel_tool_calls",
      "store",
      "include",
      "stream",
    ]);
  });

  test("stored output items are replayed verbatim and in order", async () => {
    const history: Message[] = [
      ...REQ.messages,
      {
        role: "assistant",
        content: null,
        origin: ORIGIN,
        reasoning_content: "ignored",
        tool_calls: [
          { id: "call_glob1", type: "function", function: { name: "glob", arguments: "{}" } },
        ],
        responsesItems: [RS_DONE, FC1, FC2],
      },
      { role: "tool", tool_call_id: "call_glob1", content: "a.ts" },
      { role: "tool", tool_call_id: "call_read1", content: "# Sift" },
    ];
    const { provider, calls } = setup([sse([completed()])]);
    await run(provider, { messages: history, tools: [] });
    expect(calls[0]?.body.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      RS_DONE,
      FC1,
      FC2,
      { type: "function_call_output", call_id: "call_glob1", output: "a.ts" },
      { type: "function_call_output", call_id: "call_read1", output: "# Sift" },
    ]);
  });

  test("an assistant message without stored items is rebuilt", async () => {
    const history: Message[] = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "Looking.",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "glob", arguments: '{"pattern":"*"}' } },
        ],
        responsesItems: [],
      },
      { role: "tool", tool_call_id: "c1", content: "a.ts" },
      { role: "assistant", content: null },
      { role: "assistant", content: "Done." },
    ];
    const { provider, calls } = setup([sse([completed()])]);
    await run(provider, { messages: history, tools: [] });
    expect(calls[0]?.body.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Looking.", annotations: [] }],
      },
      { type: "function_call", call_id: "c1", name: "glob", arguments: '{"pattern":"*"}' },
      { type: "function_call_output", call_id: "c1", output: "a.ts" },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Done.", annotations: [] }],
      },
    ]);
  });

  test("chat completions never sends stored output items", async () => {
    const calls: Record<string, unknown>[] = [];
    const provider = new OpenAICompatProvider({
      baseUrl: "https://api.test/v1",
      model: "m",
      getApiKey: () => TOKEN,
      fetch: async (_url, init) => {
        calls.push(JSON.parse(init.body as string) as Record<string, unknown>);
        return stream(init.signal as AbortSignal, [
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    });
    await run(provider, {
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "yo",
          origin: ORIGIN,
          reasoning_content: "private",
          responsesItems: [MSG_DONE],
        },
      ],
      tools: [],
    });
    expect(calls[0]?.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
    ]);
  });
});

describe("fixture replay", () => {
  test.each([1, 7, 4096])("text in %d-byte pieces", async (size) => {
    const { provider } = setup([sse(pieces(await fixture("responses-text"), size))]);
    const { events, error } = await run(provider);
    expect(error).toBeUndefined();
    expect(texts(events)).toEqual(["The repo", " has 3 files."]);
    expect(final(events)).toEqual({
      type: "done",
      message: {
        origin: ORIGIN,
        role: "assistant",
        content: "The repo has 3 files.",
        responsesItems: [MSG_DONE],
      },
      finishReason: "stop",
      model: "gpt-test",
      rawUsage: expect.objectContaining({
        output_tokens_details: { reasoning_tokens: 0 },
      }) as Record<string, unknown>,
      usage: callUsage({ inputTokens: 1200, outputTokens: 6, cacheReadTokens: 1024 }),
    });
  });

  test("reasoning summary parts, then parallel calls with interleaved arguments", async () => {
    const { provider } = setup([sse(pieces(await fixture("responses-reasoning-tool-calls"), 17))]);
    const { events, error } = await run(provider);
    expect(error).toBeUndefined();
    expect(texts(events)).toEqual([]);
    expect(reasoning(events)).toEqual([
      "**Plan**\n\n",
      "List the files.",
      "\n\n",
      "Then read the README.",
    ]);
    expect(final(events)).toEqual({
      type: "done",
      message: {
        origin: ORIGIN,
        role: "assistant",
        content: null,
        reasoning_content: "**Plan**\n\nList the files.\n\nThen read the README.",
        tool_calls: [
          {
            id: "call_glob1",
            type: "function",
            function: { name: "glob", arguments: '{"pattern":"*"}' },
          },
          {
            id: "call_read1",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"README.md"}' },
          },
        ],
        responsesItems: [RS_DONE, FC1, FC2],
      },
      finishReason: "tool_calls",
      model: "gpt-test",
      rawUsage: expect.objectContaining({
        output_tokens_details: { reasoning_tokens: 40 },
      }) as Record<string, unknown>,
      usage: callUsage({ inputTokens: 2048, outputTokens: 60, cacheReadTokens: 1920 }),
    });
  });

  test("a refusal is shown as text and ends as content_filter", async () => {
    const { provider } = setup([sse([await fixture("responses-refusal")])]);
    const { events } = await run(provider);
    expect(texts(events)).toEqual(["[refusal] I can't ", "help with that."]);
    const done = final(events);
    expect(done.message.content).toBe("[refusal] I can't help with that.");
    expect(done.finishReason).toBe("content_filter");
  });

  test("a usage limit mid-stream is not retried and links usage settings", async () => {
    const raw = await fixture("responses-failed-usage-limit");
    const { provider, calls } = setup(times(4, sse([raw])));
    const { events, error } = await run(provider);
    expect(events).toMatchObject([
      { type: "attempt_end", attempt: 1, error: { kind: "rate_limit" } },
    ]);
    expect([error?.kind, error?.code, error?.retryable, error?.message]).toEqual([
      "rate_limit",
      "subscription_sharing_usage_limit_exceeded",
      false,
      `You've reached your usage limit.; manage usage at ${MANAGE_USAGE_URL}`,
    ]);
    expect(MANAGE_USAGE_URL).toBe("https://chatgpt.com/settings/usage");
    expect(calls).toHaveLength(1);
  });
});

describe("events", () => {
  test("a refusal after text starts on a new line", async () => {
    const refusal = (delta: string) =>
      ev({ type: "response.refusal.delta", item_id: "m", output_index: 0, delta });
    const { provider } = setup([
      sse([textDelta("Sure"), refusal("no"), refusal("pe"), completed()]),
    ]);
    const { events } = await run(provider);
    expect(texts(events)).toEqual(["Sure", "\n[refusal] no", "pe"]);
    expect(final(events).message.content).toBe("Sure\n[refusal] nope");
  });

  test("refusal.done without deltas is shown once; after deltas it adds nothing", async () => {
    const done = (refusal: string) => ev({ type: "response.refusal.done", item_id: "m", refusal });
    const delta = ev({ type: "response.refusal.delta", item_id: "m", delta: "No." });
    const { provider } = setup([
      sse([done("No."), completed()]),
      sse([delta, done("No."), completed()]),
    ]);
    for (let i = 0; i < 2; i++) {
      const { events } = await run(provider);
      expect(texts(events)).toEqual(["[refusal] No."]);
      expect(final(events).message.content).toBe("[refusal] No.");
      expect(final(events).finishReason).toBe("content_filter");
    }
  });

  test("keeps raw cache details and counts writes inside input", async () => {
    const rawUsage = {
      output_tokens: 3,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 7, extra: 42 },
    };
    const created = ev({
      type: "response.created",
      response: { model: "served", usage: { input_tokens: 10 } },
    });
    const doneEvent = ev({
      type: "response.completed",
      response: { model: "", usage: rawUsage },
    });
    const { provider } = setup([sse([created, doneEvent])]);
    const done = final((await run(provider)).events);
    expect(done.model).toBe("served");
    expect(done.rawUsage).toEqual(rawUsage);
    expect(done.usage).toMatchObject({
      inputTokens: 10,
      cacheWriteTokens: 7,
      cacheReadTokens: 0,
      reported: { cacheReadTokens: true, cacheWriteTokens: true },
    });
  });

  test("an empty response completes with no content", async () => {
    const { provider } = setup([sse([completed(null)])]);
    expect(final((await run(provider)).events)).toEqual({
      type: "done",
      message: { origin: ORIGIN, role: "assistant", content: null },
      finishReason: "stop",
      usage: UNKNOWN_USAGE,
    });
  });

  test("a call with no argument deltas uses the done arguments", async () => {
    const { provider } = setup([
      sse([
        callAdded(0, "fc_a", "call_a", "glob"),
        callDone(0, "fc_a", "call_a", "glob", "{}"),
        completed(),
      ]),
    ]);
    const done = final((await run(provider)).events);
    expect(done.message.tool_calls).toEqual([
      { id: "call_a", type: "function", function: { name: "glob", arguments: "{}" } },
    ]);
    expect(done.finishReason).toBe("tool_calls");
  });

  test("a call that only appears in output_item.done is kept", async () => {
    const { provider } = setup([
      sse([callDone(3, "fc_z", "call_z", "grep", '{"pattern":"x"}'), completed()]),
    ]);
    const done = final((await run(provider)).events);
    expect(done.message.tool_calls?.map((c) => c.id)).toEqual(["call_z"]);
  });

  test("calls are ordered by output index, not by arrival", async () => {
    const { provider } = setup([
      sse([
        callDone(2, "fc_b", "call_b", "grep", "{}"),
        callDone(1, "fc_a", "call_a", "glob", "{}"),
        completed(),
      ]),
    ]);
    const done = final((await run(provider)).events);
    expect(done.message.tool_calls?.map((c) => c.id)).toEqual(["call_a", "call_b"]);
    expect((done.message.responsesItems as { id: string }[]).map((i) => i.id)).toEqual([
      "fc_a",
      "fc_b",
    ]);
  });

  test("arguments that disagree with their deltas are invalid", async () => {
    const bad = sse([
      callAdded(0, "fc_a", "call_a", "glob"),
      argsDelta("fc_a", '{"pattern":"a"}'),
      callDone(0, "fc_a", "call_a", "glob", '{"pattern":"b"}'),
      completed(),
    ]);
    const { provider, calls } = setup(times(4, bad));
    const { error } = await run(provider);
    expect([error?.kind, error?.code, error?.message]).toEqual([
      "server",
      "invalid_stream",
      "invalid model stream: the arguments of tool call call_a did not match their deltas",
    ]);
    expect(calls).toHaveLength(4);
  });

  test("argument deltas for an unknown item are invalid", async () => {
    const { provider } = setup(times(4, sse([argsDelta("fc_x", "{}"), completed()])));
    const { error } = await run(provider);
    expect(error?.message).toBe("invalid model stream: arguments arrived for unknown item fc_x");
  });

  test("a function_call item without an id is invalid", async () => {
    const added = ev({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", call_id: "c", name: "glob", arguments: "" },
    });
    const { provider } = setup(times(4, sse([added, completed()])));
    const { error } = await run(provider);
    expect(error?.message).toBe("invalid model stream: the tool call at output 0 has no id");
  });

  test("a finished function_call without call_id is invalid", async () => {
    const done = ev({
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "function_call", id: "fc_a", name: "glob", arguments: "{}" },
    });
    const { provider } = setup(times(4, sse([done, completed()])));
    const { error } = await run(provider);
    expect(error?.message).toBe("invalid model stream: the tool call at output 0 is incomplete");
  });

  test.each([
    ["max_output_tokens", "length"],
    ["content_filter", "content_filter"],
    ["max_messages", "other"],
    [null, "other"],
  ] as const)("incomplete because %p ends as %p", async (reason, finish) => {
    const { provider } = setup([sse([textDelta("par"), incomplete(reason)])]);
    const done = final((await run(provider)).events);
    expect(done.finishReason).toBe(finish);
    expect(done.message.content).toBe("par");
    expect(done.usage).toEqual(callUsage({ inputTokens: 10, outputTokens: 3, cacheReadTokens: 4 }));
  });

  test("an incomplete response drops calls that never finished", async () => {
    const { provider } = setup([
      sse([
        callDone(0, "fc_a", "call_a", "glob", "{}"),
        callAdded(1, "fc_b", "call_b", "grep"),
        argsDelta("fc_b", '{"pat'),
        incomplete("max_output_tokens"),
      ]),
    ]);
    const done = final((await run(provider)).events);
    expect(done.message.tool_calls?.map((c) => c.id)).toEqual(["call_a"]);
    expect(done.message.responsesItems).toEqual([
      {
        type: "function_call",
        id: "fc_a",
        call_id: "call_a",
        name: "glob",
        arguments: "{}",
        status: "completed",
      },
    ]);
  });

  test("a completed response with a call that never finished is invalid", async () => {
    const { provider } = setup(
      times(4, sse([callAdded(0, "fc_a", "call_a", "glob"), argsDelta("fc_a", "{}"), completed()])),
    );
    const { error } = await run(provider);
    expect([error?.code, error?.message]).toEqual([
      "invalid_stream",
      "invalid model stream: tool call call_a never finished",
    ]);
  });

  test("summaries of separate reasoning items are separated", async () => {
    const part = ev({ type: "response.reasoning_summary_part.added", summary_index: 0 });
    const summary = (delta: string) =>
      ev({ type: "response.reasoning_summary_text.delta", summary_index: 0, delta });
    const { provider } = setup([sse([part, summary("A"), part, summary("B"), completed()])]);
    const { events } = await run(provider);
    expect(reasoning(events)).toEqual(["A", "\n\n", "B"]);
    expect(final(events).message.reasoning_content).toBe("A\n\nB");
  });

  test("unknown event types are ignored", async () => {
    const { provider } = setup([
      sse([
        ev({ type: "response.output_text.annotation.added", annotation: {} }),
        ev({ type: "response.web_search_call.searching", item_id: "ws" }),
        textDelta("ok"),
        completed(),
      ]),
    ]);
    const { events, error } = await run(provider);
    expect(error).toBeUndefined();
    expect(texts(events)).toEqual(["ok"]);
  });

  test("a known event with the wrong shape is invalid", async () => {
    const bad = sse([ev({ type: "response.output_text.delta", delta: 5 }), completed()]);
    const { provider } = setup(times(4, bad));
    const { error } = await run(provider);
    expect(error?.message).toBe(
      "invalid model stream: a response.output_text.delta event did not have the expected shape",
    );
  });

  test("an event without a type, or not JSON, is invalid and retried", async () => {
    const { provider, calls } = setup([
      sse(['data: {"delta":"x"}\n\n']),
      sse(["data: {nope\n\n"]),
      sse([completed()]),
    ]);
    const { error } = await run(provider);
    expect(error).toBeUndefined();
    expect(calls).toHaveLength(3);
  });

  test("the terminal event stops reading and cancels the body", async () => {
    let res: Response | undefined;
    const { provider } = setup([
      (call) => {
        res = stream(call.signal, [textDelta("hi"), completed(), "STALL"]);
        return res;
      },
    ]);
    const { events, error } = await run(provider);
    expect(error).toBeUndefined();
    expect(final(events).message.content).toBe("hi");
    expect(res && tracked.get(res)?.cancelled).toBe(true);
  });

  test("a stream that ends without a terminal event after text is truncated, not retried", async () => {
    const { provider, calls } = setup([sse([textDelta("Partial")])]);
    const { events, error } = await run(provider);
    expect(texts(events)).toEqual(["Partial"]);
    expect([error?.kind, error?.code, error?.message]).toEqual([
      "network",
      "stream_truncated",
      "the model stream ended without a finish reason after 7 characters and 0 tool calls",
    ]);
    expect(calls).toHaveLength(1);
  });

  test("reasoning alone does not block a retry", async () => {
    const summary = ev({
      type: "response.reasoning_summary_text.delta",
      item_id: "rs",
      delta: "hm",
    });
    const { provider, calls } = setup([
      sse([summary]),
      sse([summary, textDelta("ok"), completed()]),
    ]);
    const { events, error } = await run(provider);
    expect(error).toBeUndefined();
    expect(reasoning(events)).toEqual(["hm", "hm"]);
    expect(final(events).message.reasoning_content).toBe("hm");
    expect(calls).toHaveLength(2);
  });

  test("an error event before any output is retried", async () => {
    const boom = sse([ev({ type: "error", code: "server_error", message: "boom", param: null })]);
    const { provider, calls } = setup([boom, sse([completed()])]);
    const { error } = await run(provider);
    expect(error).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  test("an error event after text is thrown as is", async () => {
    const { provider, calls } = setup([
      sse([
        textDelta("a"),
        ev({ type: "error", code: "server_error", message: "boom", param: null }),
      ]),
    ]);
    const { error } = await run(provider);
    expect([error?.kind, error?.message]).toEqual(["server", "boom"]);
    expect(calls).toHaveLength(1);
  });

  test("a failed response without an error object is a retryable server error", async () => {
    const failed = sse([ev({ type: "response.failed", response: { status: "failed" } })]);
    const { provider, calls } = setup(times(4, failed));
    const { error } = await run(provider);
    expect([error?.kind, error?.message]).toEqual(["server", "the model stream reported an error"]);
    expect(calls).toHaveLength(4);
  });

  test("an invalid user in the stream is an auth error, not retried", async () => {
    const event = ev({
      type: "error",
      code: "subscription_sharing_invalid_user",
      message: "Invalid user.",
      param: null,
    });
    const { provider, calls } = setup(times(4, sse([event])));
    const { error } = await run(provider);
    expect([error?.kind, error?.retryable]).toEqual(["auth", false]);
    expect(calls).toHaveLength(1);
  });

  test("an unsupported capability names the parameter and is not retried", async () => {
    const event = ev({
      type: "error",
      code: "subscription_sharing_unsupported_capability",
      message: "Unsupported input.",
      param: "input[3].content[0]",
    });
    const { provider, calls } = setup(times(4, sse([event])));
    const { error } = await run(provider);
    expect([error?.kind, error?.retryable, error?.message]).toEqual([
      "bad_request",
      false,
      "Unsupported input. (unsupported: input[3].content[0])",
    ]);
    expect(calls).toHaveLength(1);
  });
});

describe("plan errors over HTTP", () => {
  const body = (code: string, message = "nope") => JSON.stringify({ error: { code, message } });

  test.each([
    ["subscription_sharing_usage_limit_exceeded", 429, "rate_limit", 1],
    ["subscription_sharing_user_not_eligible", 403, "auth", 1],
    ["subscription_sharing_route_not_supported", 403, "bad_request", 1],
    ["subscription_sharing_unsupported_capability", 400, "bad_request", 1],
    ["chatpass_v2_scope_not_authorized", 403, "auth", 1],
    ["chatpass_v2_invalid_authorization_context", 403, "auth", 1],
    ["subscription_sharing_usage_unavailable", 503, "server", 4],
    ["subscription_sharing_user_unavailable", 503, "server", 4],
  ] as const)("%s (%d) is %s after %d request(s)", async (code, status, kind, attempts) => {
    const reply = error(status, body(code), { "x-should-retry": "true" });
    const { provider, calls } = setup(times(4, reply));
    const { error: err } = await run(provider);
    expect([err?.kind, err?.status, err?.code]).toEqual([kind, status, code]);
    expect(calls).toHaveLength(attempts);
  });

  test("an unavailable plan service honors x-should-retry: false", async () => {
    const reply = error(503, body("subscription_sharing_usage_unavailable"), {
      "x-should-retry": "false",
    });
    const { provider, calls } = setup(times(4, reply));
    const { error: err } = await run(provider);
    expect([err?.kind, err?.retryable]).toEqual(["server", false]);
    expect(calls).toHaveLength(1);
  });

  test("the usage limit ignores Retry-After and adds the usage link", async () => {
    const { provider, calls, sleeps } = setup([
      error(429, body("subscription_sharing_usage_limit_exceeded", "Usage limit reached."), {
        "retry-after": "1",
      }),
      sse([completed()]),
    ]);
    const { error: err } = await run(provider);
    expect(err?.message).toBe(`Usage limit reached.; manage usage at ${MANAGE_USAGE_URL}`);
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  test("an unsupported capability body names the parameter", async () => {
    const reply = error(
      400,
      JSON.stringify({
        error: {
          code: "subscription_sharing_unsupported_capability",
          message: "Unsupported tool.",
          param: "tools[0]",
        },
      }),
    );
    const { provider } = setup([reply]);
    const { error: err } = await run(provider);
    expect(err?.message).toBe("Unsupported tool. (unsupported: tools[0])");
  });

  test("an invalid user gets one forced token refresh, then fails", async () => {
    const reply = error(401, body("subscription_sharing_invalid_user"));
    const { provider, calls, keyArgs } = setup(times(4, reply));
    const { error: err } = await run(provider);
    expect([err?.kind, err?.status]).toEqual(["auth", 401]);
    expect(calls).toHaveLength(2);
    expect(keyArgs.map((a) => (a as { force: boolean }).force)).toEqual([false, true]);
  });

  test("a detail body supplies the message", async () => {
    const reply = error(503, JSON.stringify({ detail: "Direct routing unavailable" }));
    const { provider, calls, sleeps } = setup(times(4, reply));
    const { error: err } = await run(provider);
    expect([err?.kind, err?.message]).toEqual(["server", "Direct routing unavailable"]);
    expect(calls).toHaveLength(4);
    expect(sleeps).toHaveLength(3);
  });

  test("a 403 detail body is an auth error", async () => {
    const { provider } = setup([error(403, JSON.stringify({ detail: "Region not supported" }))]);
    const { error: err } = await run(provider);
    expect([err?.kind, err?.message]).toEqual(["auth", "Region not supported"]);
  });

  test("the token never appears in an error", async () => {
    const replies: Reply[][] = [
      [error(401), error(401)],
      times(4, sse(["data: {oops\n\n"])),
      [sse([textDelta("x")])],
    ];
    for (const r of replies) {
      const { provider } = setup(r);
      const { error: err } = await run(provider);
      expect(err).toBeInstanceOf(APIError);
      expect([err?.message, String(err?.cause), JSON.stringify(err)].join(" ")).not.toContain(
        TOKEN,
      );
    }
  });
});

describe("with the agent loop", () => {
  test("reasoning and calls are replayed on the next turn", async () => {
    const Args = z.object({}).passthrough();
    const tools = [
      defineTool({
        name: "glob",
        description: "g",
        args: Args,
        parallel: true,
        execute: async () => "README.md",
      }),
      defineTool({
        name: "read_file",
        description: "r",
        args: Args,
        parallel: true,
        execute: async () => "# Sift",
      }),
    ];
    const { provider, calls } = setup([
      sse(pieces(await fixture("responses-reasoning-tool-calls"), 64)),
      sse(pieces(await fixture("responses-text"), 64)),
    ]);
    const result = await runAgent({
      provider,
      registry: createRegistry(tools),
      ctx: { ws: new Workspace(os.tmpdir()), reads: new ReadTracker() },
      messages: REQ.messages,
      emit: () => {},
    });
    expect(result.kind).toBe("done");
    expect(calls[1]?.body.instructions).toBe("sys");
    expect(calls[1]?.body.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      RS_DONE,
      FC1,
      FC2,
      { type: "function_call_output", call_id: "call_glob1", output: "README.md" },
      { type: "function_call_output", call_id: "call_read1", output: "# Sift" },
    ]);
  });

  const overflow = {
    code: "context_length_exceeded",
    message: "Your input exceeds the context window of this model.",
  };
  test.each([
    ["an HTTP 400", error(400, JSON.stringify({ error: { ...overflow, param: "input" } }))],
    [
      "a failed response",
      sse([ev({ type: "response.failed", response: { status: "failed", error: overflow } })]),
    ],
  ] as const)("a context overflow as %s ends the run as context_limit", async (_, reply) => {
    const { provider, calls } = setup(times(4, reply));
    const result = await runAgent({
      provider,
      registry: createRegistry([]),
      ctx: { ws: new Workspace(os.tmpdir()), reads: new ReadTracker() },
      messages: REQ.messages,
      emit: () => {},
    });
    expect(result.kind).toBe("context_limit");
    expect(calls).toHaveLength(1);
  });
});

test("switching models rebuilds portable history and switching back restores encrypted items", async () => {
  const a = setup([sse([completed()])]);
  const b = setup([sse([completed()])], { model: "other" });
  const message: Message = {
    role: "assistant",
    origin: ORIGIN,
    content: "checking",
    responsesItems: [RS_DONE, FC1],
    tool_calls: [
      { id: FC1.call_id, type: "function", function: { name: FC1.name, arguments: FC1.arguments } },
    ],
  };
  const portable = [
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "checking", annotations: [] }],
    },
    { type: "function_call", call_id: FC1.call_id, name: FC1.name, arguments: FC1.arguments },
  ];
  await run(b.provider, { messages: [message], tools: [] });
  expect(b.calls[0]?.body.input).toEqual(portable);
  await run(a.provider, { messages: [message, { ...message, origin: undefined }], tools: [] });
  expect(a.calls[0]?.body.input).toEqual([RS_DONE, FC1, ...portable]);
});

test("a failed tool stream reports first output and merged usage before retry", async () => {
  let time = 0;
  const { provider } = setup(
    [
      sse([
        ev({ type: "response.created", response: { usage: { input_tokens: 9 } } }),
        callAdded(0, "fc", "c", "read"),
        ev({
          type: "response.failed",
          response: { error: { code: "server_error" }, usage: { output_tokens: 2 } },
        }),
      ]),
      sse([completed()]),
    ],
    { monotonic: () => (time += 3) },
  );
  const { events } = await run(provider);
  expect(events[0]).toMatchObject({
    type: "attempt_end",
    attempt: 1,
    firstOutputMs: 3,
    durationMs: 6,
    error: { kind: "server" },
    usage: callUsage({ inputTokens: 9, outputTokens: 2 }),
  });
  expect(events.at(-1)).toEqual({
    type: "attempt_end",
    attempt: 2,
    durationMs: 3,
    usage: callUsage({ inputTokens: 10, outputTokens: 3, cacheReadTokens: 4 }),
  });
});
