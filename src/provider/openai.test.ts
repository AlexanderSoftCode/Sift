import { describe, expect, test } from "bun:test";
import os from "node:os";
import { z } from "zod";
import { runAgent } from "../agent/loop";
import { ReadTracker } from "../tools/read_tracker";
import { createRegistry, defineTool } from "../tools/registry";
import { Workspace } from "../tools/workspace";
import { CREDENTIAL_ENV_NAMES } from "./credentials";
import { APIError } from "./errors";
import {
  abortableSleep,
  DEFAULT_HEADERS_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  type FetchLike,
  type OpenAICompatOptions,
  OpenAICompatProvider,
} from "./openai";
import type { Message, ModelRequest, ProviderEvent, ToolDefinition } from "./types";
import { callUsage } from "./types";

const KEY = "sk-test-SECRET-1234567890";
const NOW = Date.parse("2026-12-02T12:00:00Z");
const ORIGIN = "https://api.test/v1/chat/completions#test-model";
const enc = new TextEncoder();

type Part = string | { wait: number };

interface Call {
  readonly url: string;
  readonly init: RequestInit & { timeout?: boolean };
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
  readonly signal: AbortSignal;
}

type Reply = (call: Call) => Response | Promise<Response>;

function never(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

const tracked = new WeakMap<Response, { cancelled: boolean }>();

function stream(signal: AbortSignal, parts: readonly Part[], init?: ResponseInit): Response {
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
      for (;;) {
        const part = queue.shift();
        if (part === undefined) {
          c.close();
          return;
        }
        if (part === "STALL") {
          await never(signal).catch(() => {});
          return;
        }
        if (part === "DROP") {
          c.error(new TypeError("socket connection was closed unexpectedly"));
          return;
        }
        if (typeof part === "object") {
          await Bun.sleep(part.wait);
          continue;
        }
        c.enqueue(enc.encode(part));
        return;
      }
    },
    cancel() {
      state.cancelled = true;
    },
  });
  const res = new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    ...init,
  });
  tracked.set(res, state);
  return res;
}

function sse(parts: readonly Part[], init?: ResponseInit): Reply {
  return (call) => stream(call.signal, parts, init);
}

function error(status: number, body = "", headers: Record<string, string> = {}): Reply {
  return () => new Response(body, { status, headers });
}

function data(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function textChunk(content: string, finish: string | null = null): string {
  return data({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] });
}

const OPENING = data({ choices: [{ index: 0, delta: { role: "assistant", content: "" } }] });
const STOP = textChunk("", "stop");
const DONE = "data: [DONE]\n\n";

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
  let keyCalls = 0;
  const fetchFn: FetchLike = async (url, init) => {
    const call: Call = {
      url,
      init,
      body: JSON.parse(init.body as string) as Record<string, unknown>,
      headers: new Headers(init.headers),
      signal: init.signal as AbortSignal,
    };
    calls.push(call);
    const reply = replies[calls.length - 1];
    if (!reply) throw new Error(`no reply for request ${calls.length}`);
    return reply(call);
  };
  const provider = new OpenAICompatProvider({
    baseUrl: "https://api.test/v1",
    model: "test-model",
    getApiKey: () => {
      keyCalls++;
      return KEY;
    },
    fetch: fetchFn,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    now: () => NOW,
    ...extra,
  });
  return { provider, calls, sleeps, keyCalls: () => keyCalls };
}

const REQ: ModelRequest = {
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ],
  tools: [],
};

async function run(
  provider: OpenAICompatProvider,
  req: ModelRequest = REQ,
  signal: AbortSignal = new AbortController().signal,
): Promise<{ events: ProviderEvent[]; error?: APIError }> {
  const events: ProviderEvent[] = [];
  try {
    for await (const e of provider.stream(req, signal)) events.push(e);
    return { events };
  } catch (err) {
    if (!(err instanceof APIError)) throw err;
    return { events, error: err };
  }
}

function texts(events: readonly ProviderEvent[]): string[] {
  return events.flatMap((e) => (e.type === "text_delta" ? [e.text] : []));
}

function final(events: readonly ProviderEvent[]) {
  const last = events.at(-2);
  if (last?.type !== "done") throw new Error("no done event");
  const end = events.at(-1);
  if (end?.type !== "attempt_end") throw new Error("no attempt_end");
  return { ...last, usage: end.usage };
}

describe("defaults", () => {
  test("timeouts and credential env names", () => {
    expect(DEFAULT_HEADERS_TIMEOUT_MS).toBe(300_000);
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBe(900_000);
    expect(CREDENTIAL_ENV_NAMES).toEqual(["OPENAI_API_KEY", "DEEPSEEK_API_KEY"]);
  });
});

describe("request", () => {
  test("posts a streaming chat completion with usage requested", async () => {
    const { provider, calls } = setup([sse([OPENING, STOP, DONE])]);
    await run(provider);
    const [call] = calls;
    expect(call?.url).toBe("https://api.test/v1/chat/completions");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.timeout).toBe(false);
    expect(call?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(call?.headers.get("content-type")).toBe("application/json");
    expect(call?.headers.get("accept")).toBe("text/event-stream");
    expect(call?.body).toEqual({
      model: "test-model",
      messages: REQ.messages,
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  test("sends tools when there are any", async () => {
    const tool: ToolDefinition = {
      type: "function",
      function: { name: "glob", description: "find files", parameters: { type: "object" } },
    };
    const { provider, calls } = setup([sse([STOP, DONE])]);
    await run(provider, { ...REQ, tools: [tool] });
    expect(calls[0]?.body.tools).toEqual([tool]);
  });

  test("strips trailing slashes from the base URL", async () => {
    const { calls } = setup([]);
    const provider = new OpenAICompatProvider({
      baseUrl: "https://api.test/v1//",
      model: "m",
      getApiKey: () => KEY,
      fetch: async (url, init) => {
        calls.push({
          url,
          init,
          body: {},
          headers: new Headers(),
          signal: init.signal as AbortSignal,
        });
        return stream(init.signal as AbortSignal, [STOP, DONE]);
      },
    });
    await run(provider);
    expect(calls[0]?.url).toBe("https://api.test/v1/chat/completions");
  });

  test("replays reasoning_content and tool calls in history as given", async () => {
    const history: Message[] = [
      ...REQ.messages,
      {
        role: "assistant",
        content: null,
        reasoning_content: "I should list the files first.",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "glob", arguments: '{"pattern":"*"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "a.ts" },
    ];
    const { provider, calls } = setup([sse([STOP, DONE])]);
    await run(provider, {
      messages: history.map((m) => (m.role === "assistant" ? { ...m, origin: ORIGIN } : m)),
      tools: [],
    });
    expect(calls[0]?.body.messages).toEqual(history);
  });
});

describe("fixture replay", () => {
  test.each([1, 7, 4096])("OpenAI text in %d-byte pieces", async (size) => {
    const raw = await fixture("openai-text");
    const { provider } = setup([sse(pieces(raw, size))]);
    const { events, error } = await run(provider);
    expect(error).toBeUndefined();
    expect(texts(events)).toEqual(["The repo", " has 3 files."]);
    expect(final(events)).toEqual({
      type: "done",
      message: { origin: ORIGIN, role: "assistant", content: "The repo has 3 files." },
      finishReason: "stop",
      model: "gpt-5.4-mini",
      rawUsage: expect.objectContaining({
        prompt_tokens_details: { cached_tokens: 1024, audio_tokens: 0 },
      }) as Record<string, unknown>,
      usage: callUsage({ inputTokens: 1200, outputTokens: 6, cacheReadTokens: 1024 }),
    });
  });

  test("OpenAI parallel tool calls", async () => {
    const { provider } = setup([sse(pieces(await fixture("openai-parallel-tool-calls"), 13))]);
    const { events } = await run(provider);
    expect(texts(events)).toEqual([]);
    const done = final(events);
    expect(done.usage).toMatchObject({
      inputTokens: 900,
      outputTokens: 41,
      cacheReadTokens: 0,
      reported: { cacheReadTokens: true, cacheWriteTokens: false },
    });
    expect(done.finishReason).toBe("tool_calls");
    expect(done.message).toEqual({
      origin: ORIGIN,
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_glob1",
          type: "function",
          function: { name: "glob", arguments: '{"pattern":"src/**/*.ts"}' },
        },
        {
          id: "call_grep1",
          type: "function",
          function: { name: "grep", arguments: '{"pattern":"runAgent"}' },
        },
      ],
    });
  });

  test("DeepSeek reasoning with a reused tool-call index", async () => {
    const { provider } = setup([sse(pieces(await fixture("deepseek-reasoning-tool-call"), 29))]);
    const { events } = await run(provider);
    expect(events.map((e) => e.type)).toEqual([
      "reasoning_delta",
      "reasoning_delta",
      "done",
      "attempt_end",
    ]);
    const reasoning = events
      .filter((e) => e.type === "reasoning_delta")
      .map((e) => e.text)
      .join("");
    expect(reasoning).toBe("I should list the files first.");
    const done = final(events);
    expect(done.message).toEqual({
      origin: ORIGIN,
      role: "assistant",
      content: null,
      reasoning_content: "I should list the files first.",
      tool_calls: [
        {
          id: "call_00_aaa",
          type: "function",
          function: { name: "glob", arguments: '{"pattern":"*"}' },
        },
        {
          id: "call_01_bbb",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"README.md"}' },
        },
      ],
    });
    expect(done.model).toBe("deepseek-reasoner");
    expect(done.rawUsage).toMatchObject({
      prompt_cache_miss_tokens: 128,
      completion_tokens_details: { reasoning_tokens: 12 },
    });
    expect(done.usage).toEqual(
      callUsage({ inputTokens: 2048, outputTokens: 60, cacheReadTokens: 1920 }),
    );
  });

  test("Gemini calls without an index", async () => {
    const { provider } = setup([sse([await fixture("gemini-no-index")])]);
    const done = final((await run(provider)).events);
    expect(done.message.tool_calls?.map((c) => [c.id, c.function.name])).toEqual([
      ["function-call-1", "glob"],
      ["function-call-2", "grep"],
    ]);
    expect(done.usage).toEqual(callUsage({ inputTokens: 300, outputTokens: 20 }));
  });

  test("OpenRouter keepalive comments are skipped", async () => {
    const { provider } = setup([sse([await fixture("keepalive-comments")])]);
    const { events } = await run(provider);
    expect(texts(events)).toEqual(["ok"]);
    expect(final(events).message.content).toBe("ok");
    expect(final(events).usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 1,
      reported: { cacheReadTokens: false, cacheWriteTokens: false },
    });
  });

  test("an in-stream error object becomes an APIError", async () => {
    const raw = await fixture("in-stream-error");
    const { provider, calls } = setup([sse([raw]), sse([raw]), sse([raw]), sse([raw])]);
    const { events, error } = await run(provider);
    expect(events.map((e) => e.type === "attempt_end" && e.attempt)).toEqual([1, 2, 3, 4]);
    expect([error?.kind, error?.status, error?.message]).toEqual([
      "server",
      502,
      "Upstream provider returned an error",
    ]);
    expect(calls).toHaveLength(4);
  });

  test("a truncated stream after visible text is an error with no retry", async () => {
    const { provider, calls } = setup([sse([await fixture("truncated")])]);
    const { events, error } = await run(provider);
    expect(texts(events)).toEqual(["Partial ans"]);
    expect([error?.kind, error?.code]).toEqual(["network", "stream_truncated"]);
    expect(calls).toHaveLength(1);
  });
});

describe("stream end", () => {
  test("a falsy error field on a normal chunk does not abort the stream", async () => {
    const chunkWithFalse = data({
      choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
      error: false,
    });
    const chunkWithEmpty = data({
      choices: [{ index: 0, delta: { content: "!" }, finish_reason: "stop" }],
      error: "",
    });
    const { provider } = setup([sse([chunkWithFalse, chunkWithEmpty, DONE])]);
    const { events, error: err } = await run(provider);
    expect(err).toBeUndefined();
    expect(final(events).message.content).toBe("hi!");
  });

  test("[DONE] stops reading and cancels the body", async () => {
    let res: Response | undefined;
    const { provider } = setup([
      (call) => {
        res = stream(call.signal, [STOP, DONE, "STALL"]);
        return res;
      },
    ]);
    const { events, error } = await run(provider);
    expect(error).toBeUndefined();
    expect(final(events).finishReason).toBe("stop");
    expect(res && tracked.get(res)?.cancelled).toBe(true);
  });

  test("a stream that ends without [DONE] but finished is fine", async () => {
    const { provider } = setup([sse([textChunk("hi", "stop")])]);
    const { events, error } = await run(provider);
    expect(error).toBeUndefined();
    expect(final(events).message.content).toBe("hi");
  });

  test("a chunk that is not JSON is invalid_stream", async () => {
    const bad = sse(["data: {not json\n\n"]);
    const { provider, calls } = setup([bad, bad, bad, bad]);
    const { error } = await run(provider);
    expect([error?.kind, error?.code]).toEqual(["server", "invalid_stream"]);
    expect(calls).toHaveLength(4);
  });

  test("a 200 with no body is stream_truncated", async () => {
    const empty: Reply = () => new Response(null, { status: 200 });
    const { provider, calls } = setup([empty, empty, empty, empty]);
    const { error } = await run(provider);
    expect([error?.kind, error?.code]).toEqual(["network", "stream_truncated"]);
    expect(calls).toHaveLength(4);
  });
});

describe("retries", () => {
  test("429 with Retry-After waits that long, then succeeds", async () => {
    const { provider, calls, sleeps } = setup([
      error(429, JSON.stringify({ error: { message: "Rate limit reached" } }), {
        "retry-after": "2",
      }),
      sse([textChunk("ok", "stop"), DONE]),
    ]);
    const { events, error: err } = await run(provider);
    expect(err).toBeUndefined();
    expect(texts(events)).toEqual(["ok"]);
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
  });

  test("without Retry-After, backoff doubles from 500 ms", async () => {
    const { provider, sleeps } = setup([error(500), error(502), error(503), sse([STOP, DONE])]);
    const { error: err } = await run(provider);
    expect(err).toBeUndefined();
    expect(sleeps).toEqual([500, 1000, 2000]);
  });

  test("backoff uses the injected random for jitter", async () => {
    const { provider, sleeps } = setup([error(500), sse([STOP, DONE])], { random: () => 0 });
    await run(provider);
    expect(sleeps[0]).toBeCloseTo(425);
  });

  test("gives up after 3 retries with the last error", async () => {
    const { provider, calls, sleeps } = setup([
      error(500),
      error(500),
      error(500),
      error(503, JSON.stringify({ error: { message: "overloaded" } })),
      sse([STOP, DONE]),
    ]);
    const { error: err } = await run(provider);
    expect([err?.kind, err?.status, err?.message]).toEqual(["server", 503, "overloaded"]);
    expect(calls).toHaveLength(4);
    expect(sleeps).toHaveLength(3);
  });

  test("Retry-After: 0 retries immediately instead of backing off", async () => {
    const { provider, sleeps } = setup([error(429, "", { "retry-after": "0" }), sse([STOP, DONE])]);
    await run(provider);
    expect(sleeps).toEqual([0]);
  });

  test("an empty Retry-After falls back to backoff", async () => {
    const { provider, sleeps } = setup([error(429, "", { "retry-after": "" }), sse([STOP, DONE])]);
    await run(provider);
    expect(sleeps).toEqual([500]);
  });

  test("server delays are not jittered", async () => {
    const { provider, sleeps } = setup(
      [error(429, "", { "retry-after-ms": "1234" }), sse([STOP, DONE])],
      { random: () => 1 },
    );
    await run(provider);
    expect(sleeps).toEqual([1234]);
  });

  test("a server delay over 60 s fails at once and keeps its details", async () => {
    const { provider, calls, sleeps } = setup([
      error(429, JSON.stringify({ error: { message: "Quota exceeded", code: "quota" } }), {
        "retry-after": "3600",
      }),
    ]);
    const { error: err } = await run(provider);
    expect(sleeps).toEqual([]);
    expect(calls).toHaveLength(1);
    expect([err?.kind, err?.status, err?.retryAfterMs, err?.code]).toEqual([
      "rate_limit",
      429,
      3_600_000,
      "quota",
    ]);
    expect(err?.message).toContain("Quota exceeded");
    expect(err?.message).toContain("3600 s");
  });

  test("a server delay of exactly 60 s is honored", async () => {
    const { provider, sleeps } = setup([
      error(429, "", { "retry-after": "60" }),
      sse([STOP, DONE]),
    ]);
    await run(provider);
    expect(sleeps).toEqual([60_000]);
  });

  test.each([400, 403, 404, 422])("%d is not retried", async (status) => {
    const { provider, calls } = setup([error(status), sse([STOP, DONE])]);
    const { error: err } = await run(provider);
    expect(err?.status).toBe(status);
    expect(calls).toHaveLength(1);
  });

  test("context length errors carry their code and are not retried", async () => {
    const body = JSON.stringify({
      error: {
        message: "maximum context length is 128000 tokens",
        code: "context_length_exceeded",
      },
    });
    const { provider, calls } = setup([error(400, body)]);
    const { error: err } = await run(provider);
    expect([err?.kind, err?.code]).toEqual(["bad_request", "context_length"]);
    expect(calls).toHaveLength(1);
  });

  test("x-should-retry: false stops a retry on 429 and 500", async () => {
    for (const status of [429, 500]) {
      const { provider, calls } = setup([error(status, "", { "x-should-retry": "false" })]);
      const { error: err } = await run(provider);
      expect(err?.status).toBe(status);
      expect(calls).toHaveLength(1);
    }
  });

  test("x-should-retry: true retries a 400", async () => {
    const { provider, calls } = setup([
      error(400, "", { "x-should-retry": "true" }),
      sse([STOP, DONE]),
    ]);
    const { error: err } = await run(provider);
    expect(err).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  test("a network failure before the response is retried", async () => {
    const { provider, calls } = setup([
      () => Promise.reject(new TypeError("fetch failed: ECONNRESET")),
      sse([STOP, DONE]),
    ]);
    const { error: err } = await run(provider);
    expect(err).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  test("a network failure that never recovers is a network error", async () => {
    const fail = () => Promise.reject(new TypeError("fetch failed: ECONNREFUSED"));
    const { provider } = setup([fail, fail, fail, fail]);
    const { error: err } = await run(provider);
    expect(err?.kind).toBe("network");
    expect(err?.message).toContain("ECONNREFUSED");
  });

  test("a sleep that fails without an abort is rethrown as is", async () => {
    const bug = new Error("bug in sleep");
    const { provider } = setup([error(500), sse([STOP, DONE])], {
      sleep: () => Promise.reject(bug),
    });
    const iter = provider.stream(REQ, new AbortController().signal);
    await expect(Array.fromAsync(iter)).rejects.toBe(bug);
  });
});

describe("retry window", () => {
  test("a drop after only the empty opening chunk is retried", async () => {
    const { provider, calls } = setup([
      sse([OPENING, "DROP"]),
      sse([OPENING, textChunk("ok", "stop"), DONE]),
    ]);
    const { events, error: err } = await run(provider);
    expect(err).toBeUndefined();
    expect(texts(events)).toEqual(["ok"]);
    expect(calls).toHaveLength(2);
  });

  test("a drop during silent reasoning is retried", async () => {
    const thinking = data({ choices: [{ index: 0, delta: { reasoning_content: "hmm" } }] });
    const { provider, calls } = setup([sse([thinking, "DROP"]), sse([textChunk("ok", "stop")])]);
    const { events } = await run(provider);
    expect(texts(events)).toEqual(["ok"]);
    expect(final(events).message).toEqual({ origin: ORIGIN, role: "assistant", content: "ok" });
    expect(calls).toHaveLength(2);
  });

  test("a 200 with x-should-retry: false whose stream drops early is still retried", async () => {
    const { provider, calls } = setup([
      sse([OPENING, "DROP"], { headers: { "x-should-retry": "false" } }),
      sse([textChunk("ok", "stop")]),
    ]);
    const { error: err } = await run(provider);
    expect(err).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  test("a drop after visible text is an error, not a retry", async () => {
    const { provider, calls } = setup([
      sse([textChunk("Hel"), "DROP"]),
      sse([textChunk("Hello", "stop")]),
    ]);
    const { events, error: err } = await run(provider);
    expect(texts(events)).toEqual(["Hel"]);
    expect(err?.kind).toBe("network");
    expect(calls).toHaveLength(1);
  });

  test("an early truncation before any text is retried", async () => {
    const { provider, calls } = setup([sse([OPENING]), sse([textChunk("ok", "stop")])]);
    const { error: err } = await run(provider);
    expect(err).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  test("an in-stream 401 after visible text is an error, not a key refresh", async () => {
    const { provider, calls, keyCalls } = setup([
      sse([textChunk("Hel"), data({ error: { status: 401, message: "key expired" } })]),
      sse([textChunk("Hello", "stop")]),
    ]);
    const { events, error: err } = await run(provider);
    expect(texts(events)).toEqual(["Hel"]);
    expect([err?.kind, err?.status]).toEqual(["auth", 401]);
    expect(calls).toHaveLength(1);
    expect(keyCalls()).toBe(1);
  });
});

describe("auth", () => {
  test("a 401 asks for the key again and retries once without using a retry", async () => {
    const { provider, calls, sleeps, keyCalls } = setup([error(401), sse([STOP, DONE])]);
    const { error: err } = await run(provider);
    expect(err).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(keyCalls()).toBe(2);
    expect(sleeps).toEqual([]);
  });

  test("a second 401 is an auth error even with x-should-retry: true", async () => {
    const { provider, calls } = setup([
      error(401),
      error(401, JSON.stringify({ error: { message: "Incorrect API key provided" } }), {
        "x-should-retry": "true",
      }),
      sse([STOP, DONE]),
    ]);
    const { error: err } = await run(provider);
    expect([err?.kind, err?.status, err?.message]).toEqual([
      "auth",
      401,
      "Incorrect API key provided",
    ]);
    expect(calls).toHaveLength(2);
  });

  test("401, 429, 401 does not loop", async () => {
    const { provider, calls } = setup([error(401), error(429), error(401), sse([STOP, DONE])]);
    const { error: err } = await run(provider);
    expect(err?.kind).toBe("auth");
    expect(calls).toHaveLength(3);
  });

  test("the refreshed key is used", async () => {
    let n = 0;
    const { provider, calls } = setup([error(401), sse([STOP, DONE])], {
      getApiKey: () => `key-${++n}`,
    });
    await run(provider);
    expect(calls.map((c) => c.headers.get("authorization"))).toEqual([
      "Bearer key-1",
      "Bearer key-2",
    ]);
  });

  test("a failing getApiKey is an auth error", async () => {
    const { provider, calls } = setup([sse([STOP, DONE])], {
      getApiKey: () => {
        throw new Error("no key configured");
      },
    });
    const { error: err } = await run(provider);
    expect(err?.kind).toBe("auth");
    expect(err?.cause).toBeInstanceOf(Error);
    expect(calls).toHaveLength(0);
  });

  test("a 403 is not refreshed", async () => {
    const { provider, calls, keyCalls } = setup([error(403), sse([STOP, DONE])]);
    const { error: err } = await run(provider);
    expect(err?.kind).toBe("auth");
    expect(calls).toHaveLength(1);
    expect(keyCalls()).toBe(1);
  });

  test("the key never appears in an error", async () => {
    const cases: Reply[][] = [
      [error(401), error(401)],
      [error(400, JSON.stringify({ error: { message: "bad" } }))],
      [() => Promise.reject(new TypeError("fetch failed"))].concat(
        Array(3).fill(() => Promise.reject(new TypeError("fetch failed"))),
      ),
      [sse(["data: {oops\n\n"])].concat(Array(3).fill(sse(["data: {oops\n\n"]))),
      [sse([textChunk("x"), "DROP"])],
    ];
    for (const replies of cases) {
      const { provider } = setup(replies);
      const { error: err } = await run(provider);
      expect(err).toBeInstanceOf(APIError);
      const seen = [err?.message, String(err?.cause), JSON.stringify(err)].join(" ");
      expect(seen).not.toContain(KEY);
    }
  });
});

describe("timeouts", () => {
  test("a 400 response is not turned into a retryable timeout if the headers timer fired while reading it", async () => {
    const { provider, calls } = setup(
      [
        () => {
          const res = new Response(JSON.stringify({ error: { message: "bad input" } }), {
            status: 400,
          });
          const readText = res.text.bind(res);
          Object.defineProperty(res, "text", {
            value: async () => {
              await Bun.sleep(25);
              return readText();
            },
          });
          return res;
        },
        sse([STOP, DONE]),
      ],
      { headersTimeoutMs: 10 },
    );
    const { error: err } = await run(provider);
    expect([err?.kind, err?.status, err?.message]).toEqual(["bad_request", 400, "bad input"]);
    expect(calls).toHaveLength(1);
  });

  test("no response headers in time is a timeout, and the fetch is aborted", async () => {
    const { provider, calls } = setup(
      [
        (c) => never(c.signal),
        (c) => never(c.signal),
        (c) => never(c.signal),
        (c) => never(c.signal),
      ],
      { headersTimeoutMs: 20 },
    );
    const { error: err } = await run(provider);
    expect(err?.kind).toBe("timeout");
    expect(err?.message).toContain("no response");
    expect(calls).toHaveLength(4);
    expect(calls.every((c) => c.signal.aborted)).toBe(true);
  });

  test("a headers timeout then a success", async () => {
    const { provider } = setup([(c) => never(c.signal), sse([STOP, DONE])], {
      headersTimeoutMs: 20,
    });
    const { error: err } = await run(provider);
    expect(err).toBeUndefined();
  });

  test("a stalled error body is a timeout", async () => {
    const stalled: Reply = (c) => stream(c.signal, ["STALL"], { status: 500 });
    const { provider, calls } = setup([stalled, stalled, stalled, stalled], {
      headersTimeoutMs: 20,
    });
    const { error: err } = await run(provider);
    expect(err?.kind).toBe("timeout");
    expect(calls[0]?.signal.aborted).toBe(true);
  });

  test("an idle stream is a timeout, and the fetch is aborted", async () => {
    const { provider, calls } = setup([sse([textChunk("a"), "STALL"])], { idleTimeoutMs: 30 });
    const { events, error: err } = await run(provider);
    expect(texts(events)).toEqual(["a"]);
    expect(err?.kind).toBe("timeout");
    expect(err?.message).toContain("idle");
    expect(calls[0]?.signal.aborted).toBe(true);
  });

  test("an idle stream before any text is retried", async () => {
    const { provider, calls } = setup([sse([OPENING, "STALL"]), sse([textChunk("ok", "stop")])], {
      idleTimeoutMs: 20,
    });
    const { error: err } = await run(provider);
    expect(err).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  test("keepalive comments keep the stream alive", async () => {
    const keepalive: Part[] = [];
    for (let i = 0; i < 8; i++) keepalive.push({ wait: 10 }, ": OPENROUTER PROCESSING\n\n");
    const { provider } = setup([sse([...keepalive, textChunk("ok", "stop")])], {
      idleTimeoutMs: 40,
    });
    const { events, error: err } = await run(provider);
    expect(err).toBeUndefined();
    expect(texts(events)).toEqual(["ok"]);
  });

  test("time the consumer spends between events is not idle time", async () => {
    const { provider } = setup([sse([textChunk("a"), textChunk("b", "stop")])], {
      idleTimeoutMs: 20,
    });
    const seen: string[] = [];
    for await (const e of provider.stream(REQ, new AbortController().signal)) {
      if (e.type === "text_delta") {
        seen.push(e.text);
        await Bun.sleep(60);
      }
    }
    expect(seen).toEqual(["a", "b"]);
  });

  test("a consumer slow to handle done does not trip the idle timer", async () => {
    const { provider, calls } = setup([sse([textChunk("a", "stop"), DONE])], {
      idleTimeoutMs: 20,
    });
    for await (const e of provider.stream(REQ, new AbortController().signal)) {
      if (e.type === "done") await Bun.sleep(60);
    }
    expect(calls[0]?.signal.aborted).toBe(false);
  });

  test("a Bun TimeoutError from fetch is a timeout", async () => {
    const t = () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
    const { provider } = setup([t, t, t, t]);
    const { error: err } = await run(provider);
    expect(err?.kind).toBe("timeout");
  });
});

describe("cancel", () => {
  test("abort while getApiKey is pending throws cancelled without fetching", async () => {
    const ctrl = new AbortController();
    const reason = new Error("user");
    const { provider, calls } = setup([sse([textChunk("ok", "stop"), DONE])], {
      getApiKey: async () => {
        ctrl.abort(reason);
        return KEY;
      },
    });
    const { events, error: err } = await run(provider, REQ, ctrl.signal);
    expect(events).toEqual([]);
    expect(err?.kind).toBe("cancelled");
    expect(err?.cause).toBe(reason);
    expect(calls).toHaveLength(0);
  });

  test("abort during 401 key refresh throws cancelled without a second fetch", async () => {
    const ctrl = new AbortController();
    const reason = new Error("user");
    let n = 0;
    const { provider, calls } = setup([error(401), sse([textChunk("ok", "stop"), DONE])], {
      getApiKey: async () => {
        if (++n === 2) ctrl.abort(reason);
        return `key-${n}`;
      },
    });
    const { events, error: err } = await run(provider, REQ, ctrl.signal);
    expect(events).toMatchObject([{ type: "attempt_end", attempt: 1, error: { status: 401 } }]);
    expect(err?.kind).toBe("cancelled");
    expect(err?.cause).toBe(reason);
    expect(calls).toHaveLength(1);
  });

  test("abort stops waiting for a getApiKey that never settles, which gets the signal", async () => {
    const ctrl = new AbortController();
    const reason = new Error("user");
    let received: AbortSignal | undefined;
    const { provider, calls } = setup([sse([textChunk("ok", "stop"), DONE])], {
      getApiKey: (opts) => {
        received = opts?.signal;
        return new Promise<string>(() => {});
      },
    });
    setTimeout(() => ctrl.abort(reason), 20);
    const { events, error: err } = await run(provider, REQ, ctrl.signal);
    expect(received).toBe(ctrl.signal);
    expect(events).toEqual([]);
    expect(err?.kind).toBe("cancelled");
    expect(err?.cause).toBe(reason);
    expect(calls).toHaveLength(0);
  });

  test("abort while consuming a multi-event chunk stops buffered events and done", async () => {
    const ctrl = new AbortController();
    const reason = new Error("user");
    const singleChunk = textChunk("a") + textChunk("b", "stop") + DONE;
    const { provider } = setup([sse([singleChunk])]);
    const events: ProviderEvent[] = [];
    let caught: unknown;
    try {
      for await (const e of provider.stream(REQ, ctrl.signal)) {
        events.push(e);
        ctrl.abort(reason);
      }
    } catch (err) {
      caught = err;
    }
    expect(texts(events)).toEqual(["a"]);
    expect(events.some((e) => e.type === "done")).toBe(false);
    expect(caught).toBeInstanceOf(APIError);
    expect((caught as APIError).kind).toBe("cancelled");
    expect((caught as APIError).cause).toBe(reason);
  });

  test("an already-aborted signal throws cancelled without fetching or asking for the key", async () => {
    const ctrl = new AbortController();
    ctrl.abort(new Error("user"));
    const { provider, calls, keyCalls } = setup([sse([STOP, DONE])]);
    const { error: err } = await run(provider, REQ, ctrl.signal);
    expect(err?.kind).toBe("cancelled");
    expect(calls).toHaveLength(0);
    expect(keyCalls()).toBe(0);
  });

  test("abort while waiting for headers", async () => {
    const ctrl = new AbortController();
    const { provider, calls } = setup([(c) => never(c.signal)]);
    setTimeout(() => ctrl.abort(new Error("user")), 10);
    const { error: err } = await run(provider, REQ, ctrl.signal);
    expect(err?.kind).toBe("cancelled");
    expect(err?.cause).toEqual(new Error("user"));
    expect(calls[0]?.signal.aborted).toBe(true);
  });

  test("abort mid-stream", async () => {
    const ctrl = new AbortController();
    const { provider } = setup([sse([textChunk("a"), "STALL"])]);
    const events: ProviderEvent[] = [];
    let caught: unknown;
    try {
      for await (const e of provider.stream(REQ, ctrl.signal)) {
        events.push(e);
        setTimeout(() => ctrl.abort(new Error("user")), 5);
      }
    } catch (err) {
      caught = err;
    }
    expect(texts(events)).toEqual(["a"]);
    expect((caught as APIError).kind).toBe("cancelled");
  });

  test("abort during backoff", async () => {
    const ctrl = new AbortController();
    const { provider, calls } = setup([error(500), sse([STOP, DONE])], { sleep: abortableSleep });
    setTimeout(() => ctrl.abort(new Error("user")), 20);
    const started = Date.now();
    const { events, error: err } = await run(provider, REQ, ctrl.signal);
    expect(events).toMatchObject([{ type: "attempt_end", attempt: 1, error: { status: 500 } }]);
    expect(err?.kind).toBe("cancelled");
    expect(Date.now() - started).toBeLessThan(400);
    expect(calls).toHaveLength(1);
  });

  test("an early break cancels the body, clears timers and leaves no listeners", async () => {
    const ctrl = new AbortController();
    let listeners = 0;
    const add = ctrl.signal.addEventListener.bind(ctrl.signal);
    const remove = ctrl.signal.removeEventListener.bind(ctrl.signal);
    ctrl.signal.addEventListener = (...args: Parameters<typeof add>) => {
      listeners++;
      add(...args);
    };
    ctrl.signal.removeEventListener = (...args: Parameters<typeof remove>) => {
      listeners--;
      remove(...args);
    };

    let res: Response | undefined;
    const { provider, calls } = setup(
      [
        (c) => {
          res = stream(c.signal, [textChunk("a"), "STALL"]);
          return res;
        },
        error(500),
        sse([STOP, DONE]),
        sse([textChunk("x", "stop")]),
      ],
      { idleTimeoutMs: 20, headersTimeoutMs: 20, sleep: abortableSleep },
    );
    for await (const _ of provider.stream(REQ, ctrl.signal)) break;
    await Bun.sleep(50);
    expect(res && tracked.get(res)?.cancelled).toBe(true);
    expect(calls[0]?.signal.aborted).toBe(false);

    await run(provider, REQ, ctrl.signal);
    await run(provider, REQ, ctrl.signal);
    expect(listeners).toBe(0);
  });
});

describe("abortableSleep", () => {
  test("resolves after the delay and removes its listener", async () => {
    const ctrl = new AbortController();
    let removed = 0;
    const remove = ctrl.signal.removeEventListener.bind(ctrl.signal);
    ctrl.signal.removeEventListener = (...args: Parameters<typeof remove>) => {
      removed++;
      remove(...args);
    };
    await abortableSleep(5, ctrl.signal);
    expect(removed).toBe(1);
  });

  test("rejects with the abort reason", async () => {
    const ctrl = new AbortController();
    const reason = new Error("stop");
    setTimeout(() => ctrl.abort(reason), 5);
    await expect(abortableSleep(10_000, ctrl.signal)).rejects.toBe(reason);
  });
});

describe("with the agent loop", () => {
  test("a tool call turn with reasoning, then an answer", async () => {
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
        execute: async () => "1\t# Sift",
      }),
    ];
    const { provider, calls } = setup([
      sse(pieces(await fixture("deepseek-reasoning-tool-call"), 64)),
      sse(pieces(await fixture("openai-text"), 64)),
    ]);
    const completions: unknown[] = [];
    const result = await runAgent({
      provider,
      registry: createRegistry(tools),
      ctx: { ws: new Workspace(os.tmpdir()), reads: new ReadTracker() },
      messages: REQ.messages,
      emit: (event) => {
        if (event.type === "message_end") completions.push(event);
      },
    });
    expect(completions[0]).toMatchObject({
      model: "deepseek-reasoner",
      rawUsage: { prompt_cache_miss_tokens: 128 },
    });
    expect(result.kind).toBe("done");
    expect(result.usage).toMatchObject({
      calls: 2,
      inputTokens: 3248,
      outputTokens: 66,
      cacheReadTokens: 2944,
    });

    const second = calls[1]?.body.messages as Message[];
    expect(second.slice(2)).toEqual([
      {
        role: "assistant",
        content: null,
        reasoning_content: "I should list the files first.",
        tool_calls: [
          {
            id: "call_00_aaa",
            type: "function",
            function: { name: "glob", arguments: '{"pattern":"*"}' },
          },
          {
            id: "call_01_bbb",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"README.md"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_00_aaa", content: "README.md" },
      { role: "tool", tool_call_id: "call_01_bbb", content: "1\t# Sift" },
    ]);
    expect(calls[1]?.body.tools).toHaveLength(2);
  });
});

test("only the originating endpoint and model receive chat reasoning", async () => {
  const a = setup([sse([await fixture("deepseek-reasoning-tool-call")]), sse([STOP, DONE])]);
  const message = final((await run(a.provider)).events).message;
  const { origin, reasoning_content, ...portable } = message;
  for (const options of [
    { model: "other" },
    { baseUrl: "https://other.test/v1" },
    { origin: "other-account" },
  ]) {
    const b = setup([sse([STOP, DONE])], options);
    await run(b.provider, { messages: [message], tools: [] });
    expect(b.calls[0]?.body.messages).toEqual([portable]);
  }
  await run(a.provider, { messages: [message, { ...portable, reasoning_content }], tools: [] });
  expect(a.calls[1]?.body.messages).toEqual([{ ...portable, reasoning_content }, portable]);
  expect(origin).toBe(ORIGIN);
});

describe("DeepSeek reasoning fallback", () => {
  const tool: ToolDefinition = {
    type: "function",
    function: { name: "ping", description: "ping", parameters: { type: "object" } },
  };
  const baseUrl = "https://api.deepseek.com/v1";
  const partial: Message = { role: "assistant", content: "partial" };
  const prompt: Message = { role: "user", content: "continue" };
  test.each([
    [baseUrl, true, true],
    [baseUrl, false, false],
    ["https://api.deepseek.com.example.org/v1", true, false],
  ] as const)("interrupted reply at %s with tools enabled %j", async (url, enabled, fill) => {
    const { provider, calls } = setup([sse([STOP, DONE])], { baseUrl: url });
    await run(provider, { messages: [partial, prompt], tools: enabled ? [tool] : [] });
    expect(calls[0]?.body.messages).toEqual([
      fill ? { ...partial, reasoning_content: "" } : partial,
      prompt,
    ]);
  });
  test("fills missing or foreign reasoning after filtering and keeps local reasoning verbatim", async () => {
    const { provider, calls } = setup([sse([STOP, DONE])], { baseUrl, origin: "local" });
    const call: Message = {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "ping", arguments: "{}" } }],
    };
    const result: Message = { role: "tool", tool_call_id: "c1", content: "ok" };
    await run(provider, {
      messages: [
        { ...partial, origin: "local", reasoning_content: " keep " },
        prompt,
        { ...call, origin: "other", reasoning_content: "private" },
        result,
      ],
      tools: [tool],
    });
    expect(calls[0]?.body.messages).toEqual([
      { ...partial, reasoning_content: " keep " },
      prompt,
      { ...call, reasoning_content: "" },
      result,
    ]);
  });
});

test("tool fragments start output timing without blocking a retry, including usage on the error chunk", async () => {
  let time = 0;
  const { provider } = setup(
    [
      sse([
        OPENING,
        data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c" }] } }] }),
        data({ error: { status: 502, message: "lost" }, usage: { prompt_tokens: 0 } }),
      ]),
      sse([STOP, DONE]),
    ],
    { monotonic: () => (time += 4) },
  );
  const { events } = await run(provider);
  expect(events[0]).toMatchObject({
    type: "attempt_end",
    attempt: 1,
    firstOutputMs: 4,
    durationMs: 8,
    error: { status: 502 },
    usage: callUsage({ inputTokens: 0 }),
  });
  expect(events.at(-1)).toEqual({
    type: "attempt_end",
    attempt: 2,
    durationMs: 4,
    usage: callUsage({}),
  });
});

test("a throwing attempt listener escapes without sending another request", async () => {
  const { provider, calls } = setup([error(500), sse([STOP, DONE])]);
  const failure = new Error("listener");
  await expect(
    runAgent({
      provider,
      registry: createRegistry([]),
      ctx: { ws: new Workspace(os.tmpdir()), reads: new ReadTracker() },
      messages: [],
      emit: (e) => {
        if (e.type === "attempt_end") throw failure;
      },
    }),
  ).rejects.toBe(failure);
  expect(calls).toHaveLength(1);
});

test("cancellation retains reported usage and the delivered prefix before closing the turn", async () => {
  const ctrl = new AbortController();
  const { provider } = setup([
    sse([
      data({ choices: [{ delta: { content: "part" } }], usage: { completion_tokens: 2 } }),
      "STALL",
    ]),
  ]);
  const events: string[] = [];
  let failure: APIError | undefined;
  const result = await runAgent({
    provider,
    registry: createRegistry([]),
    ctx: { ws: new Workspace(os.tmpdir()), reads: new ReadTracker() },
    messages: [],
    signal: ctrl.signal,
    emit: (e) => {
      events.push(e.type);
      if (e.type === "text_delta") ctrl.abort();
      if (e.type === "attempt_end") failure = e.error;
    },
  });
  expect(failure?.kind).toBe("cancelled");
  expect(result.kind).toBe("cancelled");
  expect(result.usage).toEqual(callUsage({ outputTokens: 2 }));
  expect(events.slice(-4)).toEqual(["attempt_end", "message_append", "turn_end", "agent_end"]);
});
