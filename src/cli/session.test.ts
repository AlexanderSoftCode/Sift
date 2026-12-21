import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MAX_TURNS } from "../agent/loop";
import { calls, ScriptedProvider, text, toolCall } from "../provider/scripted";
import type { Message } from "../provider/types";
import { callUsage } from "../provider/types";
import { readFileTool } from "../tools/read_file";
import { createRegistry } from "../tools/registry";
import { Workspace } from "../tools/workspace";
import { writeFileTool } from "../tools/write_file";
import { buildContextMessage, type ContextFile } from "./context";
import { SYSTEM_PROMPT } from "./prompt";
import { Session } from "./session";

let root: string;
const contextFile: ContextFile = {
  name: "AGENTS.md",
  text: "Use bun.",
  totalBytes: 8,
  shownBytes: 8,
};
const date = "2026-12-07";

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "sift-session-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function start(createProvider: (model: string) => ScriptedProvider) {
  return new Session({
    workspace: new Workspace(root),
    registry: createRegistry([readFileTool, writeFileTool]),
    initial: { provider: "test", model: "a" },
    providers: { create: ({ model }) => createProvider(model), activate: async () => undefined },
    contextFile,
    date,
  });
}

function firstMessages(prompt: string): Message[] {
  return [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content: buildContextMessage(
        contextFile,
        {
          workspace: root,
          os: `${process.platform} ${process.arch}`,
          date,
          mode: "interactive",
        },
        prompt,
      ),
    },
  ];
}

test("switching models preserves full tool history and provider metadata", async () => {
  await writeFile(path.join(root, "file"), "contents");
  const read = {
    ...calls(toolCall("id", "read_file", { path: "file" })),
    origin: "endpoint#a",
    reasoning_content: "private",
    responsesItems: [{ type: "reasoning", encrypted_content: "opaque" }],
  };
  const a = new ScriptedProvider([
    {
      reply: read,
      usage: callUsage({
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 1,
        cacheWriteTokens: 4,
      }),
    },
    {
      reply: text("answer"),
      usage: callUsage({
        inputTokens: 20,
        outputTokens: 3,
        cacheReadTokens: 4,
        cacheWriteTokens: 6,
      }),
    },
    { reply: text("back") },
  ]);
  const b = new ScriptedProvider([{ reply: text("second") }]);
  const models: string[] = [];
  const session = start((model) => {
    models.push(model);
    return model === "a" ? a : b;
  });
  const result = await session.submit("start");
  expect(session.usage).toMatchObject({
    calls: 2,
    unknownCalls: 0,
    inputTokens: 30,
    outputTokens: 5,
    cacheReadTokens: 5,
    cacheWriteTokens: 10,
  });
  expect(result).toMatchObject({ usage: session.usage });
  expect(a.requests[0]?.messages).toEqual(firstMessages("start"));
  expect(session.turnCount).toBe(1);
  await session.select({ provider: "test", model: "b" });
  await session.submit("next");
  const history: Message[] = [
    ...firstMessages("start"),
    read,
    { role: "tool", tool_call_id: "id", content: expect.stringContaining("contents") as string },
    text("answer"),
    { role: "user", content: "next" },
  ];
  expect(b.requests[0]?.messages).toEqual(history);
  await session.select({ provider: "test", model: "a" });
  await session.submit("again");
  expect(a.requests[2]?.messages).toEqual([
    ...history,
    text("second"),
    { role: "user", content: "again" },
  ]);
  expect(models).toEqual(["a", "b", "a"]);
  expect(session.turnCount).toBe(3);
});

test("clear starts fresh and revokes earlier reads while retaining usage", async () => {
  const file = path.join(root, "file");
  await writeFile(file, "original");
  const usage = callUsage({ inputTokens: 7, outputTokens: 4, cacheReadTokens: 2 });
  const provider = new ScriptedProvider([
    { reply: calls(toolCall("r", "read_file", { path: "file" })), usage },
    { reply: text("read") },
    { reply: calls(toolCall("w", "write_file", { path: "file", content: "replacement" })) },
    { reply: text("blocked") },
  ]);
  const session = start(() => provider);
  await session.submit("read");
  expect(provider.requests[1]?.messages.at(-1)?.content).toContain("original");
  session.clear();
  expect(session.turnCount).toBe(0);
  expect(session.usage).toMatchObject({
    inputTokens: 7,
    outputTokens: 4,
    unknownCalls: 1,
    reported: { cacheReadTokens: "partial" },
  });
  await session.submit("write");
  expect(provider.requests[2]?.messages).toEqual(firstMessages("write"));
  expect(provider.requests[3]?.messages.at(-1)?.content).toContain("has not been read");
  expect(await Bun.file(file).text()).toBe("original");
});

test("a cancelled turn retains partial text and releases the session for retries", async () => {
  const provider = new ScriptedProvider([
    { chunks: ["partial"], hang: true },
    { error: new Error("offline") },
    { reply: text("ok") },
  ]);
  const session = start(() => provider);
  const streamed = Promise.withResolvers<void>();
  const pending = session.submit("start", (event) => {
    if (event.type === "text_delta") streamed.resolve();
  });
  await streamed.promise;
  expect(session.busy).toBe(true);
  await expect(session.submit("overlap")).rejects.toThrow("busy");
  await expect(session.select({ provider: "test", model: "b" })).rejects.toThrow("busy");
  expect(() => session.clear()).toThrow("busy");
  session.cancel();
  expect((await pending).kind).toBe("cancelled");
  expect(session.busy).toBe(false);
  expect(await session.submit("next")).toMatchObject({ kind: "error", reason: "provider" });
  expect(provider.requests[1]?.messages.slice(-2)).toEqual([
    text("partial"),
    { role: "user", content: "next" },
  ]);
  expect((await session.submit("retry")).kind).toBe("done");
  expect(provider.requests[2]?.messages).toEqual([
    ...firstMessages("start"),
    text("partial"),
    { role: "user", content: "next" },
    { role: "user", content: "retry" },
  ]);
});

test("a failed model switch keeps the previous name and provider together", async () => {
  const provider = new ScriptedProvider([{ reply: text("ok") }]);
  const session = start((model) => {
    if (model === "b") throw new Error("unavailable");
    return provider;
  });
  await expect(session.select({ provider: "test", model: "b" })).rejects.toThrow("unavailable");
  expect(session.model).toBe("a");
  expect((await session.submit("start")).kind).toBe("done");
  expect(provider.requests).toHaveLength(1);
});

test("a throwing event handler releases the session and leaves the first prompt uncommitted", async () => {
  const provider = new ScriptedProvider([{ reply: text("ok") }]);
  const session = start(() => provider);
  await expect(
    session.submit("first", () => {
      throw new Error("render failed");
    }),
  ).rejects.toThrow("render failed");
  expect(session.busy).toBe(false);
  expect((await session.submit("retry")).kind).toBe("done");
  expect(provider.requests[0]?.messages).toEqual(firstMessages("retry"));
});

test("the turn limit shown to the user matches the agent loop", () => {
  const session = start(() => new ScriptedProvider([]));
  expect(session.maxTurns).toBe(MAX_TURNS);
});

test("selection is session-local and provider changes preserve every prior input and tool definition", async () => {
  const a = new ScriptedProvider([{ reply: text("first") }, { reply: text("second") }]);
  const b = new ScriptedProvider([{ reply: text("third") }]);
  const options = {
    workspace: new Workspace(root),
    registry: createRegistry([readFileTool]),
    date,
    initial: { provider: "one", model: "m" },
    providers: {
      create: ({ provider }: { provider: string }) => (provider === "one" ? a : b),
      activate: async (name: string) => {
        if (name === "broken") throw new Error("unavailable");
        return "activated";
      },
    },
  };
  const session = new Session(options);
  const other = new Session(options);
  await session.submit("hello");
  await session.select({ ...options.initial, effort: "high" });
  await session.submit("again");
  await expect(session.select({ provider: "broken", model: "m" })).rejects.toThrow("unavailable");
  expect(session.selection.effort).toBe("high");
  expect(await session.select({ provider: "two", model: "n" })).toBe("activated");
  await session.submit("last");
  expect(other.selection).toEqual({ provider: "one", model: "m" });
  expect(a.requests[1]?.messages.slice(0, 2)).toEqual(a.requests[0]?.messages.slice());
  expect(b.requests[0]?.messages.slice(0, 4)).toEqual(a.requests[1]?.messages.slice());
  expect(b.requests[0]?.tools).toEqual(a.requests[0]?.tools);
});

test("a failed save rejects before activating the new provider", async () => {
  let activated = false;
  const session = new Session({
    workspace: new Workspace(root),
    registry: createRegistry([readFileTool]),
    date,
    initial: { provider: "one", model: "a" },
    providers: {
      create: () => new ScriptedProvider([]),
      activate: async () => {
        activated = true;
        return "plan notice";
      },
    },
  });
  await expect(
    session.select({ provider: "two", model: "b" }, async () => {
      throw new Error("disk full");
    }),
  ).rejects.toThrow("disk full");
  expect(activated).toBe(false);
  expect(session.selection).toEqual({ provider: "one", model: "a" });
});
