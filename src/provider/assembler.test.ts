import { describe, expect, test } from "bun:test";
import { StreamAssembler } from "./assembler";
import { APIError } from "./errors";
import { callUsage } from "./types";

type Delta = Record<string, unknown>;

function chunk(delta: Delta, finish: string | null = null, extra: Delta = {}): unknown {
  return {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finish }],
    usage: null,
    ...extra,
  };
}

function call(
  index: number | undefined,
  id: string | null | undefined,
  name?: string,
  args?: string,
): Delta {
  const fn: Delta = {};
  if (name !== undefined) fn.name = name;
  if (args !== undefined) fn.arguments = args;
  const c: Delta = { type: "function", function: fn };
  if (index !== undefined) c.index = index;
  if (id !== undefined) c.id = id;
  return c;
}

function calls(...c: Delta[]): Delta {
  return { tool_calls: c };
}

function run(chunks: unknown[]) {
  const a = new StreamAssembler();
  const visible = chunks.map((c) => a.push(c));
  return { visible, result: { ...a.finish(), usage: a.usage } };
}

function thrown(fn: () => unknown): APIError {
  try {
    fn();
  } catch (err) {
    if (!(err instanceof APIError)) throw err;
    return err;
  }
  throw new Error("expected a throw");
}

describe("text", () => {
  test("returns each non-empty content delta and assembles the message", () => {
    const { visible, result } = run([
      chunk({ role: "assistant", content: "" }),
      chunk({ content: "Hel" }),
      chunk({ content: "lo" }),
      chunk({}, "stop"),
    ]);
    expect(visible).toEqual([undefined, "Hel", "lo", undefined]);
    expect(result.message).toEqual({ role: "assistant", content: "Hello" });
    expect(result.finishReason).toBe("stop");
  });

  test("empty and null content never produce a visible delta", () => {
    const a = new StreamAssembler();
    expect(a.push(chunk({ content: "" }))).toBeUndefined();
    expect(a.push(chunk({ content: null }))).toBeUndefined();
    expect(a.push(chunk({ role: "assistant" }))).toBeUndefined();
  });

  test("no text gives content null, and no reasoning_content or tool_calls keys", () => {
    const { result } = run([chunk({ role: "assistant", content: "" }), chunk({}, "stop")]);
    expect(result.message).toEqual({ role: "assistant", content: null });
    expect(Object.keys(result.message).sort()).toEqual(["content", "role"]);
  });

  test("a chunk with two choices returns the text of both", () => {
    const a = new StreamAssembler();
    const visible = a.push({
      choices: [
        { index: 0, delta: { content: "a" } },
        { index: 1, delta: { content: "b" } },
      ],
    });
    a.push(chunk({}, "stop"));
    expect(visible).toBe("ab");
    expect(a.finish().message.content).toBe("ab");
  });
});

describe("reasoning", () => {
  test("reasoning_content is collected silently and kept verbatim", () => {
    const { visible, result } = run([
      chunk({ role: "assistant", content: null, reasoning_content: "Let me " }),
      chunk({ content: null, reasoning_content: " think.\n" }),
      chunk({ content: "Answer" }),
      chunk({}, "stop"),
    ]);
    expect(visible).toEqual([undefined, undefined, "Answer", undefined]);
    expect(result.message).toEqual({
      role: "assistant",
      content: "Answer",
      reasoning_content: "Let me  think.\n",
    });
  });

  test("empty or null reasoning deltas do not add the key", () => {
    const { result } = run([
      chunk({ content: "x", reasoning_content: "" }),
      chunk({ reasoning_content: null }, "stop"),
    ]);
    expect("reasoning_content" in result.message).toBe(false);
  });
});

describe("tool calls", () => {
  test("interleaved calls reusing the same index with distinct ids route back by id", () => {
    const { result } = run([
      chunk(calls(call(0, "call_1", "glob", '{"pattern":'))),
      chunk(calls(call(0, "call_2", "grep", '{"pattern":'))),
      chunk(calls(call(0, "call_1", undefined, '"*.ts"}'))),
      chunk(calls(call(0, "call_2", undefined, '"foo"}'))),
      chunk({}, "tool_calls"),
    ]);
    expect(
      result.message.tool_calls?.map((c) => [c.id, c.function.name, c.function.arguments]),
    ).toEqual([
      ["call_1", "glob", '{"pattern":"*.ts"}'],
      ["call_2", "grep", '{"pattern":"foo"}'],
    ]);
  });

  test("parallel calls keyed by index, arguments split across chunks", () => {
    const { result } = run([
      chunk({ role: "assistant", content: null, ...calls(call(0, "call_a", "read_file", "")) }),
      chunk(calls(call(0, undefined, undefined, '{"pa'))),
      chunk(calls(call(1, "call_b", "grep", '{"pattern"'))),
      chunk(calls(call(0, undefined, undefined, 'th":"a.ts"}'))),
      chunk(calls(call(1, undefined, undefined, ':"foo"}'))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_a",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"a.ts"}' },
        },
        {
          id: "call_b",
          type: "function",
          function: { name: "grep", arguments: '{"pattern":"foo"}' },
        },
      ],
    });
    expect(result.finishReason).toBe("tool_calls");
  });

  test("a new id on a used index starts a new call (DeepSeek index reuse)", () => {
    const { result } = run([
      chunk(calls(call(0, "call_1", "glob", '{"pattern":"*.ts"}'))),
      chunk(calls(call(0, "call_2", "grep", '{"pattern":'))),
      chunk(calls(call(0, undefined, undefined, '"x"}'))),
      chunk({}, "tool_calls"),
    ]);
    expect(
      result.message.tool_calls?.map((c) => [c.id, c.function.name, c.function.arguments]),
    ).toEqual([
      ["call_1", "glob", '{"pattern":"*.ts"}'],
      ["call_2", "grep", '{"pattern":"x"}'],
    ]);
  });

  test("a repeated id on every chunk is a continuation", () => {
    const { result } = run([
      chunk(calls(call(0, "call_1", "grep", '{"pat'))),
      chunk(calls(call(0, "call_1", undefined, 'tern":"x"}'))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "grep", arguments: '{"pattern":"x"}' } },
    ]);
  });

  test("an empty or null id on a continuation is not a new call", () => {
    const { result } = run([
      chunk(calls(call(0, "call_1", "grep", "{"))),
      chunk(calls(call(0, "", undefined, '"pattern":'))),
      chunk(calls(call(0, null, undefined, '"x"}'))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message.tool_calls?.map((c) => c.function.arguments)).toEqual([
      '{"pattern":"x"}',
    ]);
  });

  test("arguments before the id and name are kept, and the first id is adopted", () => {
    const { result } = run([
      chunk(calls(call(0, undefined, undefined, '{"pattern":'))),
      chunk(calls(call(0, "call_1", "grep", '"x"}'))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "grep", arguments: '{"pattern":"x"}' } },
    ]);
  });

  test("calls without an index are matched by id (Gemini compat)", () => {
    const { result } = run([
      chunk(calls(call(undefined, "call_1", "glob", '{"pattern":"*.ts"}'))),
      chunk(calls(call(undefined, "call_2", "grep", '{"pattern":"x"}'))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message.tool_calls?.map((c) => [c.id, c.function.name])).toEqual([
      ["call_1", "glob"],
      ["call_2", "grep"],
    ]);
  });

  test("an index-less delta repeating a known id continues that call", () => {
    const { result } = run([
      chunk(calls(call(undefined, "call_1", "grep", '{"pattern":'))),
      chunk(calls(call(undefined, "call_1", undefined, '"x"}'))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message.tool_calls?.map((c) => c.function.arguments)).toEqual([
      '{"pattern":"x"}',
    ]);
  });

  test("a delta with neither index nor id continues the last call", () => {
    const { result } = run([
      chunk(calls(call(undefined, "call_1", "grep", '{"pattern":'))),
      chunk(calls(call(undefined, undefined, undefined, '"x"}'))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message.tool_calls?.map((c) => c.function.arguments)).toEqual([
      '{"pattern":"x"}',
    ]);
  });

  test("a delta with neither index nor id and no open call is invalid", () => {
    const a = new StreamAssembler();
    const err = thrown(() => a.push(chunk(calls(call(undefined, undefined, "grep", "{}")))));
    expect([err.kind, err.code]).toEqual(["server", "invalid_stream"]);
  });

  test("arguments are not finalized early when they already parse as JSON", () => {
    const { result } = run([
      chunk(calls(call(0, "call_1", "write_file", '{"path":"a"}'))),
      chunk(calls(call(0, undefined, undefined, ""))),
      chunk(calls(call(0, undefined, undefined, " "))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message.tool_calls?.[0]?.function.arguments).toBe('{"path":"a"} ');
  });

  test("arguments are kept byte for byte, escapes untouched", () => {
    const raw = '{"text":"\\uFEFF\\n\\"q\\""}';
    const { result } = run([
      chunk(calls(call(0, "call_1", "write_file", raw.slice(0, 12)))),
      chunk(calls(call(0, undefined, undefined, raw.slice(12)))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message.tool_calls?.[0]?.function.arguments).toBe(raw);
  });

  test("a call that never got a name is invalid at finish", () => {
    const a = new StreamAssembler();
    a.push(chunk(calls(call(0, "call_1", undefined, "{}"))));
    a.push(chunk({}, "tool_calls"));
    const err = thrown(() => a.finish());
    expect([err.kind, err.code]).toEqual(["server", "invalid_stream"]);
    expect(err.message).toContain("call_1");
  });

  test("a call that never got an id is invalid at finish", () => {
    const a = new StreamAssembler();
    a.push(chunk(calls(call(0, undefined, "grep", "{}"))));
    a.push(chunk({}, "tool_calls"));
    expect(thrown(() => a.finish()).code).toBe("invalid_stream");
  });

  test("text and tool calls together", () => {
    const { result } = run([
      chunk({ content: "Looking." }),
      chunk(calls(call(0, "call_1", "glob", "{}"))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message.content).toBe("Looking.");
    expect(result.message.tool_calls).toHaveLength(1);
  });

  test("a known id on a new index continues its call", () => {
    const { result } = run([
      chunk(calls(call(0, "call_a", "glob", '{"pat'))),
      chunk(calls(call(1, "call_a", undefined, 'tern":"*"}'))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message.tool_calls).toEqual([
      { id: "call_a", type: "function", function: { name: "glob", arguments: '{"pattern":"*"}' } },
    ]);
  });

  test("a piece with neither index nor id goes to the call that last received a piece", () => {
    const { result } = run([
      chunk(calls(call(0, "call_a", "glob", "{"))),
      chunk(calls(call(1, "call_b", "grep", "{"))),
      chunk(calls(call(0, undefined, undefined, '"x":1'))),
      chunk(calls(call(undefined, undefined, undefined, "}"))),
      chunk(calls(call(1, undefined, undefined, "}"))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message.tool_calls?.map((c) => c.function.arguments)).toEqual(['{"x":1}', "{}"]);
  });

  test("a name repeated in a later chunk is not doubled", () => {
    const { result } = run([
      chunk(calls(call(0, "call_a", "read_file", '{"path":'))),
      chunk(calls(call(0, undefined, "read_file", '"a.ts"}'))),
      chunk({}, "tool_calls"),
    ]);
    expect(result.message.tool_calls?.[0]?.function).toEqual({
      name: "read_file",
      arguments: '{"path":"a.ts"}',
    });
  });
});

describe("finish reason", () => {
  test.each([
    ["stop", "stop"],
    ["tool_calls", "tool_calls"],
    ["length", "length"],
    ["content_filter", "content_filter"],
    ["function_call", "other"],
    ["insufficient_system_resource", "other"],
  ] as const)("%s maps to %s", (wire, mapped) => {
    expect(run([chunk({ content: "x" }, wire)]).result.finishReason).toBe(mapped);
  });

  test("an empty finish_reason on intermediate chunks is ignored", () => {
    const a = new StreamAssembler();
    a.push(chunk({ content: "x" }, ""));
    expect(thrown(() => a.finish()).code).toBe("stream_truncated");
  });

  test("no finish reason is a truncated stream", () => {
    const a = new StreamAssembler();
    a.push(chunk({ content: "partial" }));
    a.push(chunk(calls(call(0, "call_1", "grep", "{"))));
    const err = thrown(() => a.finish());
    expect([err.kind, err.code, err.retryable]).toEqual(["network", "stream_truncated", true]);
    expect(err.message).toContain("7 characters");
    expect(err.message).toContain("1 tool calls");
  });
});

describe("usage", () => {
  test("an empty or partial usage object does not erase earlier token counts", () => {
    const { result } = run([
      chunk({ content: "x" }, "stop", {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 12,
          prompt_tokens_details: { cached_tokens: 64 },
        },
      }),
      { choices: [], usage: {} },
      { choices: [], usage: { completion_tokens: 15 } },
    ]);
    expect(result.usage).toEqual(
      callUsage({ inputTokens: 100, outputTokens: 15, cacheReadTokens: 64 }),
    );
  });

  test("taken from the usage-only final chunk; null usage on other chunks is ignored", () => {
    const { result } = run([
      chunk({ content: "x" }),
      chunk({}, "stop"),
      {
        id: "c",
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 7,
          total_tokens: 107,
          prompt_tokens_details: { cached_tokens: 64 },
        },
      },
    ]);
    expect(result.usage).toEqual(
      callUsage({ inputTokens: 100, outputTokens: 7, cacheReadTokens: 64 }),
    );
  });

  test("DeepSeek prompt_cache_hit_tokens", () => {
    const { result } = run([
      chunk({ content: "x" }, "stop"),
      {
        choices: [],
        usage: {
          prompt_tokens: 50,
          completion_tokens: 3,
          prompt_cache_hit_tokens: 32,
          prompt_cache_miss_tokens: 18,
        },
      },
    ]);
    expect(result.usage.cacheReadTokens).toBe(32);
  });

  test("null cache details count as zero", () => {
    const { result } = run([
      chunk({ content: "x" }, "stop", {
        usage: { prompt_tokens: 5, completion_tokens: 1, prompt_tokens_details: null },
      }),
    ]);
    expect(result.usage).toEqual(callUsage({ inputTokens: 5, outputTokens: 1 }));
  });

  test("a later null usage does not erase reported usage", () => {
    const { result } = run([
      chunk({ content: "x" }, "stop", { usage: { prompt_tokens: 5, completion_tokens: 1 } }),
      chunk({}, null, { usage: null }),
    ]);
    expect(result.usage.inputTokens).toBe(5);
  });

  test("no usage at all marks the call unknown", () => {
    expect(run([chunk({ content: "x" }, "stop")]).result.usage).toMatchObject({
      unknownCalls: 1,
      reported: {
        inputTokens: false,
        outputTokens: false,
        cacheReadTokens: false,
        cacheWriteTokens: false,
      },
    });
  });
});

describe("chunk shape", () => {
  test("unknown fields are ignored", () => {
    const { result } = run([
      {
        ...(chunk({ content: "x", refusal: null, audio: {} }, "stop") as object),
        system_fingerprint: "fp",
        service_tier: "default",
      },
    ]);
    expect(result.message.content).toBe("x");
  });

  test("a chunk that is not an object is invalid", () => {
    for (const bad of [
      null,
      "text",
      42,
      { choices: "nope" },
      { choices: [{ delta: { content: 5 } }] },
    ]) {
      const err = thrown(() => new StreamAssembler().push(bad));
      expect([err.kind, err.code]).toEqual(["server", "invalid_stream"]);
    }
  });
});

test("keeps the served model and last raw usage while combining split reports", () => {
  const rawUsage = {
    prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 7, audio_tokens: 1 },
    extra: 42,
  };
  const { result } = run([
    chunk({ content: "ok" }, "stop", {
      model: "served",
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    }),
    { choices: [], model: "", usage: rawUsage },
  ]);
  expect(result).toMatchObject({
    model: "served",
    rawUsage,
    usage: {
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 7,
      unknownCalls: 0,
      reported: {
        inputTokens: true,
        outputTokens: true,
        cacheReadTokens: true,
        cacheWriteTokens: true,
      },
    },
  });
});
