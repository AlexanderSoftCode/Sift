import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runAgent } from "../agent/loop";
import { Output } from "../cli/output";
import { MemoryStream } from "../cli/test_streams";
import { APIError } from "../provider/errors";
import { calls, ScriptedProvider, text, toolCall } from "../provider/scripted";
import { addUsage, callUsage, UNKNOWN_USAGE, ZERO_USAGE } from "../provider/types";
import { ReadTracker } from "../tools/read_tracker";
import { createRegistry } from "../tools/registry";
import { Workspace } from "../tools/workspace";
import { runsDir } from "./paths";
import { readLog } from "./reader";
import { createRecorder } from "./recorder";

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
    root: dir,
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
    emit: recorder.record,
    provider: new ScriptedProvider([
      {
        chunks: ["delta"],
        reasoningChunks: ["reasoning"],
        reply: calls(toolCall("a", "unknown", {})),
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
  expect(records.map((r) => r.type)).toEqual([
    "run_start",
    "agent_start",
    "turn_start",
    "message_end",
    "tool_start",
    "tool_end",
    "turn_end",
    "turn_start",
    "message_end",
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
    usage: UNKNOWN_USAGE,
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
  expect(records[3]?.data).toEqual({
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
    emit: recorder.record,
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

test("workspace paths are relative without rewriting sibling directories or storing change snapshots", async () => {
  const { recorder, file } = setup();
  recorder.record({
    type: "tool_end",
    agentId: "0",
    callId: "a",
    content: `${path.join(dir, "src", "a.ts")} ${dir}-other`,
    change: {
      path: "src/a.ts",
      absPath: path.join(dir, "src", "a.ts"),
      kind: "edit",
      before: "private before",
      after: "private after",
    },
  });
  recorder.close();
  const raw = await Bun.file(file).text();
  expect(raw).not.toContain("private");
  const { records } = await readLog(file);
  expect(records[1]?.data).toEqual({ callId: "a", content: `./src/a.ts ${dir}-other` });
});

test("Windows workspace paths in text and serialized arguments use forward slashes", async () => {
  const root = "C:\\work\\repo";
  const { recorder, file } = setup({ root });
  const name = "read_file";
  const args = JSON.stringify({ path: `${root}\\src\\a.ts`, content: "sentence.\nnext" });
  recorder.record({ type: "tool_start", agentId: "0", callId: "a", name, args });
  recorder.record({
    type: "tool_end",
    agentId: "0",
    callId: "a",
    content: "C:\\work\\repo\\src\\a.ts",
  });
  recorder.close();
  const { records } = await readLog(file);
  expect(records[1]?.data).toMatchObject({
    args: JSON.stringify({ path: "./src/a.ts", content: "sentence.\nnext" }),
  });
  expect(records[2]?.data).toMatchObject({ content: "./src/a.ts" });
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

test("quoted Windows paths preserve adjacent JSON escapes in both call records", async () => {
  const root = "C:\\work\\repo";
  const { recorder, file } = setup({ root });
  const args = {
    command: `type "${root}\\src\\a.ts"\ncd "${root}"`,
    content: `${root}\\a.ts\nnext\t${root}\\b.ts\tcol`,
    path: `${root}\\my dir\\a.ts`,
    copy: `copy ${root}\\a.ts ${root}\\b.ts D:\\outside`,
  };
  const call = toolCall("a", "bash", args);
  recorder.record({
    type: "message_end",
    agentId: "0",
    message: calls(call),
    usage: UNKNOWN_USAGE,
    finishReason: "tool_calls",
  });
  recorder.record({
    type: "tool_start",
    agentId: "0",
    callId: "a",
    name: "bash",
    args: call.function.arguments,
  });
  recorder.close();
  const { records } = await readLog(file);
  const expected = JSON.stringify({
    command: 'type "./src/a.ts"\ncd "."',
    content: "./a.ts\nnext\t./b.ts\tcol",
    path: "./my dir/a.ts",
    copy: "copy ./a.ts ./b.ts D:\\outside",
  });
  expect(records[1]?.data).toMatchObject({
    message: { tool_calls: [{ function: { arguments: expected } }] },
  });
  expect(records[2]?.data).toMatchObject({ args: expected });
});

test("bare workspace roots next to markup and punctuation preserve sibling names", async () => {
  const { recorder, file } = setup({ root: "/tmp/repo" });
  recorder.record({
    type: "tool_end",
    agentId: "0",
    callId: "a",
    content:
      "`/tmp/repo` [/tmp/repo] <dir>/tmp/repo</dir> {/tmp/repo} /tmp/repo. /tmp/repo.git /tmp/repo-other",
  });
  recorder.close();
  expect((await readLog(file)).records[1]?.data).toMatchObject({
    content: "`.` [.] <dir>.</dir> {.} .. /tmp/repo.git /tmp/repo-other",
  });
});

test("workspace replacement leaves outside paths, URLs and Windows command syntax alone", async () => {
  const { recorder, file } = setup({ root: "C:\\work\\repo" });
  const args = JSON.stringify({
    command: "C:\\work\\repo\\bin\\rg.exe \\d+ src\\main.ts \\\\server\\share",
    text: "C:\\work\\repo. Use a\\b.",
    copy: 'copy "C:\\work\\repo\\my dir\\a" D:\\outside',
    list: "set PATH=C:\\work\\repo\\bin;D:\\outside\\bin",
    other: "dir=(C:\\work\\repo),other\\path",
  });
  recorder.record({ type: "tool_start", agentId: "0", name: "bash", callId: "a", args });
  recorder.record({
    type: "tool_end",
    agentId: "0",
    callId: "a",
    content: "PATH=C:\\work\\repo\\bin;D:\\outside\\bin",
  });
  recorder.close();
  const { records } = await readLog(file);
  expect(records[1]?.data).toMatchObject({
    args: JSON.stringify({
      command: "./bin/rg.exe \\d+ src\\main.ts \\\\server\\share",
      text: ".. Use a\\b.",
      copy: 'copy "./my dir/a" D:\\outside',
      list: "set PATH=./bin;D:\\outside\\bin",
      other: "dir=(.),other\\path",
    }),
  });
  expect(records[2]?.data).toMatchObject({ content: "PATH=./bin;D:\\outside\\bin" });
});

test("a workspace suffix in another path or URL does not identify the workspace", async () => {
  const { recorder, file } = setup({ root: "/tmp/repo" });
  const outside = "/var/backups/tmp/repo/a.ts https://example.com/tmp/repo";
  recorder.record({
    type: "tool_end",
    agentId: "0",
    callId: "a",
    content: `${outside} /tmp/repo/a.ts`,
  });
  recorder.close();
  expect((await readLog(file)).records[1]?.data).toMatchObject({ content: `${outside} ./a.ts` });
});

test("rewrite JSON string tokens without reformatting other arguments or rounding numbers", async () => {
  const { recorder, file, out } = setup({ root: "/tmp/repo" });
  out.redact("test-token");
  const args =
    '{ "path": "\\/tmp\\/repo\\/a", "id": 9007199254740993, "id": 1e3, "other": "\\u0041", "nested": [{"test-\\u0074oken":"test-\\u0074oken"}] }';
  const expected =
    '{ "path": "./a", "id": 9007199254740993, "id": 1e3, "other": "\\u0041", "nested": [{"[redacted]":"[redacted]"}] }';
  recorder.record({
    type: "message_end",
    agentId: "0",
    message: { ...text(""), responsesItems: [{ type: "function_call", arguments: args }] },
    usage: UNKNOWN_USAGE,
    finishReason: "tool_calls",
  });
  recorder.record({ type: "tool_start", agentId: "0", name: "read_file", callId: "a", args });
  recorder.close();
  const { records } = await readLog(file);
  expect(records[1]?.data).toMatchObject({
    message: { responsesItems: [{ arguments: expected }] },
  });
  expect(records[2]?.data).toMatchObject({ args: expected });
});

test("an unfinished argument string still hides its workspace and credential", async () => {
  const { recorder, file, out } = setup({ root: "C:\\work\\repo" });
  out.redact("test-token");
  const args = '{"command":"C:\\\\work\\\\repo\\\\rg.exe test-\\u0074oken \\u00';
  recorder.record({ type: "tool_start", agentId: "0", name: "bash", callId: "a", args });
  recorder.close();
  expect((await readLog(file)).records[1]?.data).toMatchObject({
    args: '{"command":"./rg.exe [redacted] \\u00',
  });
});
