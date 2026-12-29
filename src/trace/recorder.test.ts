import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as loop from "../agent/loop";
import { runAgent } from "../agent/loop";
import { Output } from "../cli/output";
import { Session } from "../cli/session";
import { MemoryStream } from "../cli/test_streams";
import { APIError } from "../provider/errors";
import { OpenAICompatProvider } from "../provider/openai";
import { calls, ScriptedProvider, text, toolCall } from "../provider/scripted";
import {
  addUsage,
  callUsage,
  type Message,
  type Provider,
  UNKNOWN_USAGE,
  ZERO_USAGE,
} from "../provider/types";
import { ReadTracker } from "../tools/read_tracker";
import { createRegistry } from "../tools/registry";
import { Workspace } from "../tools/workspace";
import { logPath, runsDir } from "./paths";
import { readLog } from "./reader";
import { createRecorder } from "./recorder";
import { LogRecord } from "./schema";

function history(records: LogRecord[]) {
  const messages: Message[] = [];
  let checkpoint = 0;
  for (const { type, data, agentId } of records) {
    if (agentId !== "0") continue;
    if (type === "run_start" || type === "session_prompt") {
      checkpoint = messages.length;
      messages.push(...data.messages);
    } else if (type === "message_append") messages.push(data.message);
    else if (type === "session_clear") messages.length = 0;
    else if (type === "session_rollback") messages.length = checkpoint;
  }
  return messages;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "sift-log-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(overrides: Partial<Parameters<typeof createRecorder>[0]> = {}) {
  const out = new Output(new MemoryStream(), new MemoryStream());
  const warnings: string[] = [];
  let tick = 100;
  const recorder = createRecorder({
    dir,
    tools: [],
    now: () => new Date("2026-01-02T03:04:05.006Z"),
    monotonic: () => (tick += 0.25),
    scrub: (s) => out.scrubLog(s),
    warn: (s) => warnings.push(s),
    ...overrides,
  });
  const messages = [{ role: "user" as const, content: "check" }];
  recorder.start(messages, { provider: "test", model: "requested", effort: "high" });
  const [id] = readdirSync(dir);
  if (!id) throw new Error("missing run directory");
  return { recorder, out, warnings, messages, id, file: path.join(dir, id, "events.jsonl") };
}

test("one wall anchor and monotonic offsets, serialized tools hash and turn usage match the run", async () => {
  const { recorder, messages, file, id } = setup();
  expect(id).toMatch(/^20260102-030405-006-[0-9a-f]{12}$/);
  const result = await runAgent({
    messages,
    registry: createRegistry([]),
    ctx: { ws: new Workspace(dir), reads: new ReadTracker() },
    emit: (event) => recorder.record(event),
    provider: new ScriptedProvider([
      {
        chunks: ["delta"],
        reasoningChunks: ["reasoning"],
        reply: {
          ...calls(toolCall("a", "unknown", {})),
          origin: "test#requested",
          reasoning_content: "reasoning",
          responsesItems: [{ type: "reasoning", encrypted_content: "opaque" }],
        },
        usage: callUsage({ inputTokens: 19, outputTokens: 4, cacheWriteTokens: 8 }),
      },
      {
        reply: text("done 🐈"),
        usage: callUsage({ inputTokens: 32, outputTokens: 3, cacheReadTokens: 16 }),
      },
    ]),
  });
  recorder.close();
  const { records, warning } = await readLog(file);
  expect(warning).toBeUndefined();
  expect(result.messages).toEqual(history(records));
  expect(records.map((r) => r.type)).toEqual([
    "run_start",
    "agent_start",
    "turn_start",
    "attempt_end",
    "message_end",
    "message_append",
    "tool_start",
    "tool_end",
    "message_append",
    "turn_end",
    "turn_start",
    "attempt_end",
    "message_end",
    "message_append",
    "turn_end",
    "agent_end",
  ]);
  expect(records[0]?.data).toEqual({
    messages,
    startedAt: "2026-01-02T03:04:05.006Z",
    provider: "test",
    model: "requested",
    effort: "high",
    toolsHash: new Bun.CryptoHasher("sha256").update("[]").digest("hex"),
  });
  expect(records.map((r) => r.elapsedMs)).toEqual(records.map((_, i) => i / 4));
  const usage = records.reduce(
    (total, r) => (r.type === "turn_end" ? addUsage(total, r.data.usage) : total),
    ZERO_USAGE,
  );
  expect(usage).toEqual(result.usage);
  expect(records.at(-1)?.data).toEqual({ kind: "done", usage });
});

test("late credentials are removed from nested provider data, arguments and errors", async () => {
  const { recorder, out, file } = setup();
  const secret = 'refreshed-"key\\value';
  out.redact(secret);
  const call = toolCall("a", "read_file", { path: secret });
  const agentId = "0";
  recorder.record({
    agentId,
    type: "message_end",
    message: { ...calls(call), responsesItems: [{ nested: [secret], [secret]: secret }] },
    model: "served",
    rawUsage: { custom: 1 },
    finishReason: "tool_calls",
  });
  recorder.record({
    agentId,
    type: "tool_start",
    callId: "a",
    name: "read_file",
    args: call.function.arguments,
  });
  recorder.record({
    type: "message_append",
    agentId,
    message: { ...calls(call), responsesItems: [{ nested: [secret] }] },
  });
  recorder.record({
    type: "message_append",
    agentId,
    message: { role: "tool", tool_call_id: "a", content: secret },
  });
  const cause = new APIError("auth", secret, { status: 401, cause: new Error("private detail") });
  recorder.record({
    agentId,
    type: "agent_end",
    result: { kind: "error", reason: "provider", cause, usage: UNKNOWN_USAGE, messages: [] },
  });
  recorder.close();
  const raw = await Bun.file(file).text();
  expect(raw).not.toContain("refreshed-");
  expect(raw).not.toContain("private detail");
  expect(raw).not.toContain("stack");
  const { records } = await readLog(file);
  expect(records[1]?.data).toMatchObject({
    model: "served",
    rawUsage: { custom: 1 },
    message: { responsesItems: [{ nested: ["[redacted]"] }] },
  });
  expect(records[2]?.data).toMatchObject({ args: '{"path":"[redacted]"}' });
  expect(records[3]?.data).toMatchObject({
    message: { responsesItems: [{ nested: ["[redacted]"] }] },
  });
  expect(records[4]?.data).toMatchObject({ message: { content: "[redacted]" } });
  expect(records[5]?.data).toEqual({
    kind: "error",
    reason: "provider",
    usage: UNKNOWN_USAGE,
    cause: { name: "APIError", message: "[redacted]", kind: "auth", status: 401 },
  });
});

test("a short write stops recording, keeps the completed prefix and lets the agent finish", async () => {
  let writes = 0;
  const { recorder, warnings, messages, file } = setup({
    write: (fd, line) => writeSync(fd, ++writes === 2 ? line.slice(0, 10) : line),
  });
  const result = await runAgent({
    messages,
    registry: createRegistry([]),
    ctx: { ws: new Workspace(dir), reads: new ReadTracker() },
    emit: (event) => recorder.record(event),
    provider: new ScriptedProvider([{ reply: text("ok") }]),
  });
  recorder.close();
  expect(result.kind).toBe("done");
  expect(result.messages.at(-1)?.content).toBe("ok");
  expect(writes).toBe(2);
  expect(warnings).toHaveLength(1);
  expect(recorder.failed).toBe(true);
  const { records, warning } = await readLog(file);
  expect(records.map((r) => r.type)).toEqual(["run_start"]);
  expect(warning).toContain("incomplete");
});

test("reject a complete corrupt record and a sequence gap", async () => {
  const { recorder, file } = setup();
  recorder.close();
  const first = await Bun.file(file).text();
  for (const bad of ["{", "{}", first.trimEnd().replace('"seq":1', '"seq":3')]) {
    await Bun.write(file, `${first}${bad}\n`);
    await expect(readLog(file)).rejects.toThrow("line 2");
  }
});

test("use only absolute XDG state directories", () => {
  expect(runsDir({ XDG_STATE_HOME: "relative" })).toBe(
    path.join(os.homedir(), ".local", "state", "sift", "runs"),
  );
  expect(runsDir({ XDG_STATE_HOME: dir })).toBe(path.join(dir, "sift", "runs"));
});

test("tool_end keeps its output and logs only the changed lines of a file, without its absolute path", async () => {
  const { recorder, file } = setup();
  const content = `${path.join(dir, "output")} ${dir}-other`;
  const beforeHash = "a".repeat(64);
  const afterHash = "b".repeat(64);
  recorder.record({
    type: "tool_end",
    agentId: "0",
    callId: "a",
    content,
    change: {
      path: "src/a.ts",
      absPath: path.join(dir, "src", "a.ts"),
      kind: "edit",
      before: "private\nold\r\nprivate\nlast",
      after: "private\nnew\r\nprivate\nlast\n",
      beforeHash,
      afterHash,
    },
  });
  recorder.close();
  const raw = await Bun.file(file).text();
  expect(raw).not.toContain("private");
  expect(raw).not.toContain(path.join(dir, "src"));
  const { records } = await readLog(file);
  expect(records[1]?.data).toEqual({
    callId: "a",
    content,
    change: {
      path: "src/a.ts",
      kind: "edit",
      beforeHash,
      afterHash,
      diff: [
        { start: 1, removed: "old\r\n", added: "new\r\n" },
        { start: 3, removed: "last", added: "last\n" },
      ],
    },
  });
});

test("a change names the fields redaction altered, not ones that contain the marker", async () => {
  const { recorder, out, file } = setup();
  out.redact("sk-secret-1");
  const add = (name: string, before: string, after: string) =>
    recorder.record({
      type: "tool_end",
      agentId: "0",
      callId: "a",
      content: "",
      change: {
        path: name,
        absPath: name,
        kind: "overwrite",
        before,
        after,
        beforeHash: "a".repeat(64),
        afterHash: "b".repeat(64),
      },
    });
  add("a", "x\n", "[redacted]\n");
  add("a", "x\n", "key=sk-secret-1\n");
  add("a", "key=sk-secret-1\n", "x\n");
  add("sk-secret-1/a", "x\n", "y\n");
  recorder.close();
  expect(await Bun.file(file).text()).not.toContain("sk-secret-1");
  const { records } = await readLog(file);
  expect(records.flatMap((r) => (r.type === "tool_end" ? [r.data.change?.redacted] : []))).toEqual([
    undefined,
    ["diff"],
    ["diff"],
    ["path"],
  ]);
});

test("a created file is logged without a beforeHash, and any other change with one", () => {
  const parse = (kind: string, beforeHash?: string) =>
    LogRecord.safeParse({
      v: 1,
      seq: 1,
      elapsedMs: 0,
      agentId: "0",
      type: "tool_end",
      data: {
        callId: "a",
        content: "",
        change: { path: "a", kind, beforeHash, afterHash: "b".repeat(64), diff: [] },
      },
    }).success;
  const hash = "a".repeat(64);
  expect([parse("create"), parse("edit"), parse("overwrite")]).toEqual([true, false, false]);
  expect([parse("create", hash), parse("edit", hash), parse("overwrite", hash)]).toEqual([
    false,
    true,
    true,
  ]);
});

test("logged paths use / where the OS separator is a backslash, and keep it in file names elsewhere", () => {
  expect(logPath("src\\a.ts", "\\")).toBe("src/a.ts");
  expect(logPath("src/a\\b.ts", "/")).toBe("src/a\\b.ts");
});

test("invalid UTF-8 in a complete line is corruption, not replacement text", async () => {
  const { recorder, file } = setup();
  recorder.close();
  const bytes = await Bun.file(file).bytes();
  const offset = Buffer.from(bytes).indexOf("check");
  bytes[offset] = 0xff;
  await Bun.write(file, bytes);
  await expect(readLog(file)).rejects.toThrow("line 1");
});

test("arguments and output are logged byte for byte except for escaped credentials", async () => {
  const { recorder, file, out } = setup();
  out.redact("test-token");
  const args = String.raw`{ "command": "C:\\work\\repo\\bin\\rg.exe \\d+ \"C:\\work\\repo\\src\\a.ts\"&&C:\\work\\repo\\test.cmd", "id": 9007199254740993, "id": 1e3, "other": "\u0041\/b", "auth": "test-\u0074oken" }`;
  const expected = args.replace(String.raw`test-\u0074oken`, "[redacted]");
  const content = String.raw`{"cwd":"C:\\work\\repo","token":"test-\u0074ok\u0065n"}`;
  recorder.record({
    type: "message_end",
    agentId: "0",
    message: {
      ...calls({ id: "a", type: "function", function: { name: "bash", arguments: args } }),
      responsesItems: [{ type: "function_call", arguments: args }],
    },
    finishReason: "tool_calls",
  });
  recorder.record({ type: "tool_start", agentId: "0", name: "bash", callId: "a", args });
  recorder.record({ type: "tool_end", agentId: "0", callId: "a", content });
  recorder.close();
  const { records } = await readLog(file);
  expect(records[1]?.data).toMatchObject({
    message: {
      tool_calls: [{ function: { arguments: expected } }],
      responsesItems: [{ arguments: expected }],
    },
  });
  expect(records[2]?.data).toMatchObject({ args: expected });
  expect(records[3]?.data).toMatchObject({
    content: String.raw`{"cwd":"C:\\work\\repo","token":"[redacted]"}`,
  });
});

test("escaped credentials are redacted in malformed and unfinished arguments", async () => {
  const { recorder, file, out } = setup();
  out.redact("test-token");
  const malformed = String.raw`{"a":"C:\Users\user","auth":"test-\u0074oken"}`;
  const unfinished = String.raw`{"command":"rg test-\u0074oken \u00`;
  recorder.record({ type: "tool_start", agentId: "0", name: "bash", callId: "a", args: malformed });
  recorder.record({
    type: "tool_start",
    agentId: "0",
    name: "bash",
    callId: "b",
    args: unfinished,
  });
  recorder.close();
  const { records } = await readLog(file);
  expect(records[1]?.data).toMatchObject({
    args: String.raw`{"a":"C:\Users\user","auth":"[redacted]"}`,
  });
  expect(records[2]?.data).toMatchObject({ args: String.raw`{"command":"rg [redacted] \u00` });
});

for (const finishReason of ["length", "content_filter", "cancel"] as const) {
  for (const content of [" \n", "  partial\n"]) {
    test(`${finishReason} with ${content.trim() ? "partial" : "blank"} text rebuilds exact history`, async () => {
      const { recorder, messages, file } = setup();
      const controller = new AbortController();
      const cancelled = finishReason === "cancel";
      const result = await runAgent({
        messages,
        registry: createRegistry([]),
        ctx: { ws: new Workspace(dir), reads: new ReadTracker() },
        signal: controller.signal,
        emit(event) {
          recorder.record(event);
          if (event.type === "text_delta") controller.abort();
        },
        provider: new ScriptedProvider([
          cancelled ? { chunks: [content] } : { reply: text(content), finishReason },
        ]),
      });
      recorder.close();
      const { records } = await readLog(file);
      expect(records.map((r) => r.type)).toEqual([
        "run_start",
        "agent_start",
        "turn_start",
        ...(cancelled ? [] : ["attempt_end" as const, "message_end" as const]),
        ...(content.trim() ? ["message_append" as const] : []),
        "turn_end",
        "agent_end",
      ]);
      expect(result.messages).toEqual(history(records));
      expect(result.messages).toEqual(content.trim() ? [...messages, text(content)] : messages);
    });
  }
}

test("parallel tool results append in call order after both tools finish", async () => {
  const { recorder, messages, file } = setup();
  const gate = Promise.withResolvers<void>();
  const result = await runAgent({
    messages,
    registry: {
      definitions: [],
      isParallel: () => true,
      async dispatch(_, call) {
        if (call.id === "a") await gate.promise;
        return { content: call.id };
      },
    },
    ctx: { ws: new Workspace(dir), reads: new ReadTracker() },
    emit(event) {
      recorder.record(event);
      if (event.type === "tool_end" && event.callId === "b") gate.resolve();
    },
    provider: new ScriptedProvider([
      { reply: calls(toolCall("a", "read", {}), toolCall("b", "read", {})) },
      { reply: text("done") },
    ]),
  });
  recorder.close();
  const { records } = await readLog(file);
  expect(
    records.flatMap((r) => {
      if (r.type === "tool_end") return [r.data.callId];
      if (r.type === "message_append" && r.data.message.role === "tool")
        return [r.data.message.tool_call_id];
      if (r.type === "turn_end") return ["end"];
      return [];
    }),
  ).toEqual(["b", "a", "a", "b", "end", "end"]);
  expect(result.messages).toEqual(history(records));
});

function interactive(provider: Provider, monotonic?: () => number) {
  const recorder = createRecorder({
    dir,
    tools: [],
    scrub: (s) => s,
    monotonic,
    warn: (message) => {
      throw new Error(message);
    },
  });
  const session = new Session({
    workspace: new Workspace(dir),
    registry: createRegistry([]),
    initial: { provider: "test", model: "a" },
    providers: { create: () => provider, activate: async () => undefined },
    date: "2026-12-25",
    recorder,
  });
  async function records() {
    const dirs = readdirSync(dir);
    expect(dirs).toHaveLength(1);
    return (await readLog(path.join(dir, String(dirs[0]), "events.jsonl"))).records;
  }
  return { session, recorder, records };
}

test("a listener throwing at agent_end rolls back just that prompt, even at EOF", async () => {
  const provider = new ScriptedProvider(() => ({ reply: text("answer") }));
  const { session, recorder, records } = interactive(provider);
  const failure = new Error("render failed");
  try {
    for (const prompt of ["first", "follow-up"]) {
      const before = session.turnCount ? history(await records()) : [];
      await expect(
        session.submit("discard", (event) => {
          if (event.type === "agent_end") throw failure;
        }),
      ).rejects.toBe(failure);
      const log = await records();
      expect(history(log)).toEqual(before);
      expect(log.slice(-2).map((r) => r.type)).toEqual(["agent_end", "session_rollback"]);
      await session.submit(prompt);
      const request = provider.requests.at(-1)?.messages;
      expect(request).toEqual(history(await records()).slice(0, -1));
      expect(request?.at(-1)?.content).toContain(prompt);
    }
    expect(session.usage.calls).toBe(4);
  } finally {
    recorder.close();
  }
});

test("session prompts log only new messages and successful selection changes", async () => {
  const provider = new ScriptedProvider(() => ({ reply: text("answer") }));
  const { session, recorder, records } = interactive(provider);
  const initial = { provider: "test", model: "b" };
  const effort = { ...initial, effort: "high" };
  const switched = { provider: "other", model: "c" };
  try {
    session.clear();
    await session.select(initial);
    expect(readdirSync(dir)).toEqual([]);
    await session.submit("first");
    expect((await records())[0]?.data).toMatchObject(initial);
    await session.select(effort);
    await expect(
      session.select(switched, async () => {
        throw new Error("failed");
      }),
    ).rejects.toThrow("failed");
    await session.select(switched);
    await session.submit("second");
    expect(history(await records())).toEqual([
      ...(provider.requests[1]?.messages ?? []),
      text("answer"),
    ]);
    session.clear();
    expect(history(await records())).toEqual([]);
    await session.submit("third");
    const log = await records();
    expect(log.filter((r) => r.type === "session_select").map((r) => r.data)).toEqual([
      effort,
      switched,
    ]);
    expect(log.filter((r) => r.type === "session_prompt").map((r) => r.data.messages)).toEqual([
      [{ role: "user", content: "second" }],
      [...(provider.requests[2]?.messages ?? [])],
    ]);
    expect(log.filter((r) => r.type === "turn_start").map((r) => r.data.turn)).toEqual([1, 1, 1]);
    expect(history(log)).toEqual([...(provider.requests[2]?.messages ?? []), text("answer")]);
    expect(session.usage.calls).toBe(3);
  } finally {
    recorder.close();
  }
});

test("a shared listener records child turns without charging them to session usage", async () => {
  const parent = callUsage({ inputTokens: 12 });
  const child = callUsage({ inputTokens: 34 });
  const { session, recorder, records } = interactive(
    new ScriptedProvider([{ reply: text("parent"), usage: parent }]),
  );
  const run = loop.runAgent;
  const spy = spyOn(loop, "runAgent").mockImplementationOnce(async (options) => {
    await run({
      ...options,
      provider: new ScriptedProvider([{ reply: text("child"), usage: child }]),
      agentId: "1",
      parentId: "0",
    });
    return run(options);
  });
  try {
    const result = await session.submit("run");
    const log = await records();
    expect(result).toMatchObject({ messages: history(log), usage: parent });
    expect(log.filter((r) => r.agentId === "1").every((r) => r.parentId === "0")).toBe(true);
    const totals = new Map<string, typeof parent>();
    for (const record of log) {
      if (record.type === "turn_end") {
        totals.set(
          record.agentId,
          addUsage(totals.get(record.agentId) ?? ZERO_USAGE, record.data.usage),
        );
      }
    }
    expect(totals).toEqual(
      new Map([
        ["0", parent],
        ["1", child],
      ]),
    );
    expect(session.usage).toEqual(parent);
  } finally {
    spy.mockRestore();
    recorder.close();
  }
});

test("request gaps and usage span a refresh, a dropped stream and a follow-up prompt", async () => {
  let time = 0;
  let requests = 0;
  const provider = new OpenAICompatProvider({
    baseUrl: "https://api.test",
    model: "a",
    monotonic: () => time + 1000,
    getApiKey: ({ force }) => {
      time += force ? 8 : 2;
      return "fake";
    },
    sleep: async () => {
      time += 50;
    },
    fetch: async () => {
      time += 5;
      if (++requests === 1) return new Response("", { status: 401 });
      const chunk =
        requests === 2
          ? { choices: [{ delta: { reasoning_content: "thinking" } }], usage: { prompt_tokens: 7 } }
          : {
              choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 3, completion_tokens: 1 },
            };
      return new Response(`data: ${JSON.stringify(chunk)}\n\n`);
    },
  });
  const { session, recorder, records } = interactive(provider, () => time);
  try {
    await session.submit("first");
    expect(session.usage).toEqual({
      ...callUsage({ inputTokens: 10, outputTokens: 1 }),
      reported: { ...callUsage({ inputTokens: 10 }).reported, outputTokens: "partial" },
    });
    time += 30;
    await session.submit("second");
    const log = await records();
    const attempts = log.filter((r) => r.type === "attempt_end");
    expect(
      attempts.map(({ elapsedMs, data }) => [
        data.attempt,
        elapsedMs - data.durationMs,
        elapsedMs,
        data.firstOutputMs,
      ]),
    ).toEqual([
      [1, 2, 7, undefined],
      [2, 15, 20, 5],
      [3, 70, 75, 5],
      [1, 107, 112, 5],
    ]);
    expect(attempts[0]?.data.error).toMatchObject({ kind: "auth", status: 401 });
    expect(attempts[1]?.data.usage).toEqual(callUsage({ inputTokens: 7 }));
    expect(attempts.filter((r) => !r.data.error).map((r) => r.data.usage.inputTokens)).toEqual([
      3, 3,
    ]);
    for (const type of ["turn_end", "agent_end"] as const) {
      const totals = log.flatMap((r) => (r.type === type ? [r.data.usage] : []));
      expect(totals.map((u) => u.inputTokens)).toEqual([10, 3]);
      expect(totals.reduce(addUsage, ZERO_USAGE)).toEqual(session.usage);
    }
  } finally {
    recorder.close();
  }
});
