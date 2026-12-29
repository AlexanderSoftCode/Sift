import { expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { calls, ScriptedProvider, text, toolCall } from "../../provider/scripted";
import { callUsage } from "../../provider/types";
import { tempDirs } from "../../test_dir";
import { createRegistry, defineTool } from "../../tools/registry";
import { Defaults } from "../defaults";
import { MODEL, startSession, waitFor } from "../test_session";

const tempDir = tempDirs("sift-tui-");

for (const [key, code] of [
  ["Escape", "\x1b"],
  ["Ctrl+C", "\x03"],
] as const) {
  test(`${key} interrupts without submitting or losing the draft`, async () => {
    const provider = new ScriptedProvider([
      { chunks: ["partial answer"], hang: true },
      { chunks: ["recovered"], reply: text("recovered") },
    ]);
    const s = startSession({ dir: tempDir(), cols: 100, rows: 20, provider });
    await s.send("start");
    await waitFor(s.screen, (rows) => rows.some((row) => row.includes("partial answer")));
    s.stdin.send("next prompt\r");
    s.stdin.send(code);
    await waitFor(s.screen, (rows) => rows.some((row) => row.includes("Interrupted.")));
    expect(provider.requests).toHaveLength(1);
    await s.ask("");
    expect(provider.requests[1]?.messages.slice(-2)).toEqual([
      text("partial answer"),
      { role: "user", content: "next prompt" },
    ]);
    expect(await s.exit()).toBe(0);
    expect(s.stdin.rawMode).toBe(false);
    expect(s.raw.join("")).toContain("\x1b[?2004l");
  });
}

test("thinking only affects display and clear leaves earlier output visible", async () => {
  const answer = { ...text("visible answer"), reasoning_content: "hidden reasoning" };
  const provider = new ScriptedProvider([
    { reasoningChunks: ["hidden reasoning"], chunks: ["visible answer"], reply: answer },
    { reply: text("second") },
    { reply: text("third") },
  ]);
  const s = startSession({ dir: tempDir(), cols: 100, rows: 30, provider });
  await waitFor(s.screen, (rows) => rows.some((row) => row.includes("❯")));
  s.stdin.send("/thinking\r");
  await s.ask("first");
  await s.ask("follow up");
  expect(provider.requests[1]?.messages.at(-2)).toEqual(answer);
  s.stdin.send("/clear\r");
  await s.ask("fresh");
  expect(provider.requests[2]?.messages).toHaveLength(2);
  const output = (await s.screen.lines()).join("\n");
  expect(output).toContain("visible answer");
  expect(output).toContain("Conversation cleared.");
  expect(output).not.toContain("hidden reasoning");
  await s.exit();
});

test("SIGTERM during streaming restores the terminal and removes listeners", async () => {
  const provider = new ScriptedProvider([{ chunks: ["working"], hang: true }]);
  const stream = spyOn(provider, "stream");
  const s = startSession({ dir: tempDir(), cols: 100, rows: 20, provider });
  await s.send("start");
  await waitFor(s.screen, (rows) => rows.some((row) => row.includes("working")));
  s.signals.emit("SIGTERM");
  expect(await s.done).toBe(143);
  expect(stream.mock.calls[0]?.[1].aborted).toBe(true);
  expect(s.signals.eventNames()).toEqual([]);
  expect(s.resizeListeners.size).toBe(0);
  expect(s.stdin.listenerCount).toBe(0);
  expect(s.stdin.rawMode).toBe(false);
  expect(s.raw.at(-1)).toBe("\x1b[?2004l");
});

test("streamed progress and provider errors are scrubbed before rendering", async () => {
  const secret = "private-test-value";
  const provider = new ScriptedProvider([
    {
      chunks: ["checking private-", "test-value", " private-\x07test-value"],
      error: new Error(`failed ${secret}\x1b[5J`),
    },
    { chunks: ["recovered"], reply: text("recovered") },
  ]);
  const s = startSession({ dir: tempDir(), cols: 100, rows: 20, provider });
  s.out.redact(secret);
  await s.ask("start");
  await s.ask("retry");
  const lines = (await s.screen.lines()).join("\n");
  expect(lines).toContain("checking [redacted] [redacted]");
  expect(lines).toContain("Provider error: failed [redacted]");
  expect(lines).toContain("recovered");
  expect(s.raw.join("")).not.toContain(secret);
  expect(s.raw.join("")).not.toContain("\x1b[5J");
  await s.exit();
});

test("each turn stops its spinner before the next prompt or exit", async () => {
  const provider = new ScriptedProvider([{ reply: text("one") }, { reply: text("two") }]);
  const s = startSession({ dir: tempDir(), cols: 100, rows: 20, provider });
  const start = spyOn(globalThis, "setInterval");
  const stop = spyOn(globalThis, "clearInterval");
  try {
    await s.ask("first");
    await s.ask("second");
    await s.exit();
    expect(start.mock.results).toHaveLength(2);
    for (const timer of start.mock.results) {
      expect(stop).toHaveBeenCalledWith(timer.value);
    }
  } finally {
    start.mockRestore();
    stop.mockRestore();
  }
});

test("a failed direct model change reports the error and keeps the session usable", async () => {
  const provider = new ScriptedProvider([{ reply: text("ok") }]);
  const s = startSession({
    dir: tempDir(),
    cols: 100,
    rows: 20,
    provider,
    createProvider(model) {
      if (model !== MODEL) throw new Error("sign-in expired");
      return provider;
    },
  });
  await waitFor(s.screen, (rows) => rows.some((row) => row.includes("❯")));
  s.stdin.send("/model another\r");
  await s.ask("retry");
  expect((await s.screen.lines()).join("\n")).toContain("sign-in expired");
  expect(provider.requests).toHaveLength(1);
  await s.exit();
});

for (const cols of [40, 60])
  test(`rows too wide for ${cols} columns are shortened with an ellipsis, not cut at the edge`, async () => {
    const dir = tempDir();
    const workspace = path.join(
      dir,
      "a-workspace-folder-with-a-rather-long-name",
      "nested-project",
    );
    await mkdir(workspace, { recursive: true });
    const running = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const bash = defineTool({
      name: "bash",
      description: "Run a command.",
      args: z.object({ command: z.string() }),
      execute: async () => {
        running.resolve();
        await release.promise;
        return "ok";
      },
    });
    const command =
      "printf '%s\\n' alpha beta gamma delta epsilon zeta eta theta iota kappa lambda";
    const s = startSession({
      dir,
      cols,
      rows: 24,
      workspace,
      registry: createRegistry([bash]),
      provider: new ScriptedProvider([
        { reply: calls(toolCall("c1", "bash", { command })) },
        { chunks: ["Done."], reply: text("Done.") },
      ]),
    });
    const fits = (rows: readonly string[]) =>
      expect(rows.filter((r) => Bun.stringWidth(r) > cols - 2)).toEqual([]);

    await waitFor(s.screen, (rows) => rows.some((r) => r.includes("❯")));
    const idle = await s.screen.visible();
    fits(idle);
    expect(idle.filter((r) => r.includes("…") && r.endsWith("-project"))).toHaveLength(2);
    expect(idle.some((r) => /❯ Ask anything.*…$/.test(r))).toBe(true);

    s.stdin.send("run it\r");
    await running.promise;
    await waitFor(s.screen, (rows) => rows.some((r) => r.includes("bash: printf")));
    const busy = await s.screen.visible();
    fits(busy);
    expect(busy.some((r) => /^ {2}\S bash: printf .*… {2}\d+(ms|\.\ds)$/.test(r))).toBe(true);
    expect(busy.some((r) => r.startsWith("  esc to interrupt "))).toBe(cols >= 60);

    release.resolve();
    await waitFor(s.screen, (rows) => rows.some((r) => r.includes("Done.")));
    expect(await s.exit()).toBe(0);
  });

for (const cols of [60, 100])
  test(`model picker discovery, filtering and resize at ${cols} columns`, async () => {
    const pending =
      Promise.withResolvers<{ id: string; name?: string; contextWindow?: number }[]>();
    let signal: AbortSignal | undefined;
    const s = startSession({
      dir: tempDir(),
      cols,
      rows: 30,
      provider: new ScriptedProvider([]),
      source: {
        list: () => [
          { name: "test", ready: true },
          { name: "chatgpt", ready: true },
        ],
        metadata: (_, id) => ({ id }),
        listModels: async (name, cancel) => {
          if (name === "chatgpt") throw Error("offline");
          signal = cancel;
          return pending.promise;
        },
      },
    });
    const see = (text: string) => waitFor(s.screen, (lines) => lines.join("\n").includes(text));
    await see("❯");
    s.stdin.send("/model\r");
    await see("Loading models");
    await see("chatgpt: offline");
    s.stdin.send("\x1b");
    await see("Ask anything");
    expect(signal?.aborted).toBe(true);
    s.stdin.send("/model\r");
    pending.resolve([
      { id: "flash", name: "DeepSeek V4.1 Flash", contextWindow: 128000 },
      { id: "pro" },
    ]);
    await see("flash");
    s.stdin.send("v4.1");
    await see('Use "v4.1" with test');
    expect((await s.screen.visible()).join("\n")).toContain("→   flash  128.0k");
    s.resize(cols === 60 ? 100 : 60, 30);
    await Bun.sleep(65);
    expect((await s.screen.visible()).join("\n")).not.toContain("    pro");
    s.stdin.send("\x1b[B\r");
    await see("Switched model to v4.1");
    await s.exit();
  });

test("plan and API defaults stay distinct, a failed save keeps the picker open", async () => {
  const s = startSession({
    dir: tempDir(),
    cols: 100,
    rows: 30,
    provider: new ScriptedProvider([]),
    source: {
      list: () => [
        { name: "test", ready: true },
        { name: "chatgpt", ready: true },
      ],
      metadata: (_, id) => ({ id }),
      listModels: async (provider) => [
        {
          id: MODEL,
          ...(provider === "chatgpt" ? { contextWindow: 272000, maxContextWindow: 872000 } : {}),
          efforts: ["high"],
          descriptions: { high: "More reasoning" },
        },
      ],
    },
  });
  const see = (text: string) => waitFor(s.screen, (lines) => lines.join("\n").includes(text));
  await see("❯");
  s.stdin.send("/model\r");
  await see("ChatGPT · Plan");
  expect((await s.screen.visible()).join("\n")).toContain("test-model  272k / 872k max");
  s.stdin.send("\x1b[B\x13");
  await see("Saved model default");
  s.stdin.send("/effort\r");
  await see("More reasoning");
  s.stdin.send("\x1b[B\x13");
  await see("Saved effort default");
  await see("chatgpt/test-model · effort high · thinking");
  const file = path.join(s.dir, "defaults.json");
  expect(await Bun.file(file).json()).toEqual({
    version: 1,
    configs: {
      "config.json": {
        selection: { provider: "chatgpt", model: MODEL },
        efforts: { chatgpt: { [MODEL]: "high" } },
      },
    },
  });
  s.stdin.send("/model\r");
  await see("→ ✓ test-model · default");
  await writeFile(file, "broken");
  s.stdin.send("\x1b[A\x13");
  await see("Cannot read valid defaults");
  expect(await Bun.file(file).text()).toBe("broken");
  expect((await s.screen.visible()).join("\n")).toContain("Select a model");
  s.stdin.send("\r");
  await see("API charges may apply");
  await s.exit();
});

test("typing an unknown effort selects the typed level on Enter and default clears it", async () => {
  const s = startSession({
    dir: tempDir(),
    cols: 100,
    rows: 20,
    provider: new ScriptedProvider([]),
  });
  const see = (text: string) => waitFor(s.screen, (lines) => lines.join("\n").includes(text), 700);
  await see("❯");
  s.stdin.send("/effort\r");
  await see("Supported effort levels are unknown");
  s.stdin.send("custom\r");
  await see("Reasoning effort: custom");
  s.stdin.send("/effort default\r");
  await see("Reasoning effort: default");
  await s.exit();
});

test("saving the active model skips switch/effort warnings, no-op keys keep errors, and duplicate ids do not trap navigation", async () => {
  const dir = tempDir();
  const file = path.join(dir, "defaults.json");
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      configs: { "config.json": { efforts: { test: { [MODEL]: "unsupported" } } } },
    }),
  );
  const defaults = new Defaults(path.join(dir, "config.json"), { provider: "test", model: MODEL });
  await defaults.load([]);
  const s = startSession({
    dir,
    cols: 100,
    rows: 30,
    defaults,
    provider: new ScriptedProvider([]),
    source: {
      list: () => [{ name: "test", ready: true }],
      metadata: (_, id) => ({ id, efforts: ["low"] }),
      listModels: async () => [
        { id: MODEL, efforts: ["low"] },
        { id: MODEL, efforts: ["low"] },
        { id: "next-model" },
      ],
    },
  });
  const see = (text: string) => waitFor(s.screen, (lines) => lines.join("\n").includes(text));
  await see("❯");
  // Saving the active model should not warn about an unused saved effort or say "Switched model"
  s.stdin.send("/model\r");
  await see("next-model");
  s.stdin.send("\x13");
  await see("Saved model default");
  const afterSave = (await s.screen.lines()).join("\n");
  expect(afterSave).not.toContain("Ignoring unsupported saved effort");
  expect(afterSave).not.toContain(`Switched model to ${MODEL}`);

  // Corrupt defaults: a no-op key (Left arrow) must not clear the visible error
  await writeFile(file, "broken");
  s.stdin.send("/model\r");
  await see("next-model");
  s.stdin.send("\x13");
  await see("Cannot read valid defaults");
  s.stdin.send("\x1b[D");
  await Bun.sleep(50);
  expect((await s.screen.visible()).join("\n")).toContain("Cannot read valid defaults");

  // Duplicate model IDs must not trap Down-arrow navigation
  s.stdin.send("\x1b[B\r");
  await see("Switched model to next-model");
  await s.exit();
});

test("/usage distinguishes zero reads from unknown writes and suppresses partial hit rates", async () => {
  const provider = new ScriptedProvider([
    {
      reply: text("one"),
      usage: callUsage({ inputTokens: 20, outputTokens: 3, cacheReadTokens: 0 }),
    },
    { reply: text("two") },
  ]);
  const s = startSession({ dir: tempDir(), cols: 80, rows: 30, provider });
  await waitFor(s.screen, (rows) => rows.some((r) => r.includes("❯")));
  s.stdin.send("/usage\r");
  await waitFor(s.screen, (rows) => rows.some((row) => row.includes("No model calls yet.")));
  expect((await s.screen.lines()).join("\n")).not.toContain("unknown");
  await s.ask("first");
  s.stdin.send("/usage\r");
  await waitFor(s.screen, (rows) => rows.some((row) => row.includes("Cache write: unknown")));
  expect((await s.screen.lines()).join("\n")).toContain("Cache read: 0 (0%)");
  await s.ask("second");
  s.stdin.send("/usage\r");
  await waitFor(s.screen, (rows) => rows.some((row) => row.includes("Calls without usage: 1")));
  const last = (await s.screen.lines()).join("\n").split("Session usage").at(-1);
  expect(last).toContain("Cache read: 0 (partial)");
  expect(last).not.toContain("%");
  await s.exit();
});
