import { describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { LocalExecutor } from "../../exec/local";
import { calls, ScriptedProvider, text, toolCall } from "../../provider/scripted";
import type { AssistantMessage, ModelRequest, Provider, ProviderEvent } from "../../provider/types";
import { callUsage, UNKNOWN_USAGE } from "../../provider/types";
import { createTools } from "../../tools/index";
import { createRegistry, defineTool, type ToolRegistry } from "../../tools/registry";
import { resolveRipgrep } from "../../tools/ripgrep";
import { Workspace } from "../../tools/workspace";
import { tempDirs } from "../../test_dir";
import type { ContextFile } from "../context";
import { Defaults } from "../defaults";
import { Output } from "../output";
import { Session } from "../session";
import { MemoryStream } from "../test_streams";
import { type InteractiveInput, type InteractiveOptions, runInteractive } from "./interactive";
import { renderMarkdown } from "./markdown";
import { TestScreen } from "./test_screen";

const MODEL = "test-model";
const TOKEN = /w\d{4}/g;
const HAS_TOKEN = /w\d{4}/;

const tempDir = tempDirs("sift-tui-");

class FakeStdin implements InteractiveInput {
  readonly isTTY = true;
  rawMode = false;
  private readonly listeners = new Set<(chunk: string | Buffer) => void>();

  get listenerCount() {
    return this.listeners.size;
  }
  setRawMode(mode: boolean) {
    this.rawMode = mode;
  }
  resume() {}
  pause() {}
  setEncoding() {}
  on(_event: "data", listener: (chunk: string | Buffer) => void) {
    this.listeners.add(listener);
  }
  off(_event: "data", listener: (chunk: string | Buffer) => void) {
    this.listeners.delete(listener);
  }
  send(data: string) {
    for (const listener of this.listeners) listener(data);
  }
}

interface PacedStep {
  readonly reasoning?: readonly string[];
  readonly chunks?: readonly string[];
  readonly reply?: AssistantMessage;
}

/** Streams each chunk after a real delay, so frames render while the reply is incomplete. */
class PacedProvider implements Provider {
  readonly requests: ModelRequest[] = [];

  constructor(
    private readonly steps: readonly PacedStep[],
    private readonly delayMs = 6,
  ) {}

  async *stream(req: ModelRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    const step = this.steps[this.requests.length];
    this.requests.push(req);
    if (!step) throw new Error("PacedProvider: no step left");
    for (const t of step.reasoning ?? []) {
      await Bun.sleep(this.delayMs);
      signal.throwIfAborted();
      yield { type: "reasoning_delta", text: t };
    }
    for (const t of step.chunks ?? []) {
      await Bun.sleep(this.delayMs);
      signal.throwIfAborted();
      yield { type: "text_delta", text: t };
    }
    const message = step.reply ?? text((step.chunks ?? []).join(""));
    yield {
      type: "done",
      message,
      finishReason: message.tool_calls?.length ? "tool_calls" : "stop",
      usage: UNKNOWN_USAGE,
    };
  }
}

interface SessionOptions {
  /** Holds config.json, and is the workspace unless one is given */
  readonly dir: string;
  defaults?: Defaults;
  source?: InteractiveOptions["source"];
  readonly cols: number;
  readonly rows: number;
  readonly provider: Provider;
  readonly workspace?: string;
  readonly registry?: ToolRegistry;
  readonly contextFile?: ContextFile;
  readonly createProvider?: (model: string) => Provider;
  /** Snapshot scrollback + screen, and the inline-code shading, after every write */
  readonly record?: boolean;
}

function startSession(opts: SessionOptions) {
  const screen = new TestScreen(opts.cols, opts.rows);
  const stdin = new FakeStdin();
  const raw: string[] = [];
  const frames: Promise<string[]>[] = [];
  const shaded: Promise<string[]>[] = [];
  const resizeListeners = new Set<() => void>();
  const stdout = {
    get columns() {
      return screen.columns;
    },
    get rows() {
      return screen.rows;
    },
    write(chunk: string) {
      screen.write(chunk);
      raw.push(chunk);
      if (opts.record) {
        frames.push(allLines(screen));
        shaded.push(shadedText(screen));
      }
      return true;
    },
  };
  const signals = new EventEmitter();
  const out = new Output(new MemoryStream(), new MemoryStream());
  const done = runInteractive({
    defaults:
      opts.defaults ??
      new Defaults(path.join(opts.dir, "config.json"), { provider: "test", model: MODEL }),
    source: opts.source,
    session: new Session({
      workspace: new Workspace(opts.workspace ?? opts.dir),
      registry: opts.registry ?? createRegistry([]),
      providers: {
        create: ({ model }) => opts.createProvider?.(model) ?? opts.provider,
        activate: async () => undefined,
      },
      initial: { provider: "test", model: MODEL },
      ...(opts.contextFile ? { contextFile: opts.contextFile } : {}),
      date: "2026-12-07",
    }),
    out,
    stdout,
    stdin,
    signals,
    onResize(listener) {
      resizeListeners.add(listener);
      return () => resizeListeners.delete(listener);
    },
  });

  return {
    dir: opts.dir,
    screen,
    stdin,
    raw,
    frames,
    shaded,
    signals,
    done,
    resizeListeners,
    out,
    resize(cols: number, rows: number) {
      screen.resize(cols, rows);
      for (const listener of resizeListeners) listener();
    },
    /** Send a prompt and wait until the turn ends and the idle frame is drawn. */
    async send(prompt: string) {
      await waitFor(screen, (rows) => rows.some((r) => r.includes("❯")));
      const from = raw.length;
      stdin.send(`${prompt}\r`);
      await waitFor(screen, () => raw.slice(from).some((c) => c.includes("to interrupt")));
    },
    async ask(prompt: string) {
      await this.send(prompt);
      await waitFor(screen, (rows) => !rows.some(isBusyRow));
    },
    async exit() {
      stdin.send("/exit\r");
      return await done;
    },
  };
}

function allLines(screen: TestScreen): Promise<string[]> {
  return screen.lines();
}

/** The text on the inline-code background, one entry per row that has any. */
async function shadedText(screen: TestScreen): Promise<string[]> {
  return (await screen.cells()).flatMap((row) => {
    const cells = row.filter((c) => c.style.includes("bg:236"));
    return cells.length > 0 ? [cells.map((c) => c.char).join("")] : [];
  });
}

async function waitFor(
  screen: TestScreen,
  ready: (visible: string[]) => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await Bun.sleep(10);
    if (ready(await screen.visible())) return;
    if (Date.now() > deadline) throw new Error("waitFor: timed out");
  }
}

function words(from: number, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `w${String(from + i).padStart(4, "0")}`);
}

function chunked(s: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

/** Every frame shows w0001..wK in order, once each, and K never goes down. */
function expectWordsNeverVanish(frames: readonly string[][]): void {
  let shown = 0;
  for (const frame of frames) {
    const tokens = [...(frame.join("\n").match(TOKEN) ?? [])];
    expect(tokens).toEqual(words(1, tokens.length));
    expect(tokens.length).toBeGreaterThanOrEqual(shown);
    shown = tokens.length;
  }
}

/** The finished reply appears exactly as a fresh render at this width, as consecutive rows. */
function expectRenderedReply(
  dir: string,
  all: readonly string[],
  markdown: string,
  cols: number,
): void {
  const expected = Bun.stripANSI(renderMarkdown(markdown, { workspaceRoot: dir, cols }))
    .split("\n")
    .map((l) => l.trimEnd());
  const start = all.indexOf(expected[0] ?? "");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(all.slice(start, start + expected.length)).toEqual(expected);
}

function isBusyRow(row: string): boolean {
  return /^ {2}\S (Thinking…|Responding…|\w+:)/.test(row) || row.includes("to interrupt");
}

function isDivider(row: string): boolean {
  return /^ {2}─{8,}$/.test(row);
}

describe("runInteractive (regression specs)", () => {
  test("streams reasoning, colored file diffs, backtick pills, slash commands, and multi-turn history", async () => {
    const dir = tempDir();
    await writeFile(path.join(dir, "hello.txt"), "hello world\n");
    const provider = new ScriptedProvider([
      {
        reasoningChunks: ["Let me inspect ", "hello.txt first."],
        reply: calls(toolCall("c1", "read_file", { path: "hello.txt" })),
      },
      {
        reply: calls(
          toolCall("c2", "edit_file", {
            path: "hello.txt",
            old_string: "hello world",
            new_string: "hello sift",
          }),
        ),
      },
      {
        chunks: ["Updated it. Run `bun test` to verify."],
        reply: text("Updated it. Run `bun test` to verify."),
      },
      { chunks: ["Follow-up confirmed."], reply: text("Follow-up confirmed.") },
    ]);
    const models: string[] = [];
    const s = startSession({
      dir,
      cols: 80,
      rows: 40,
      provider,
      registry: createRegistry(
        createTools({ rgPath: resolveRipgrep(), executor: new LocalExecutor() }),
      ),
      contextFile: { name: "AGENTS.md", text: "Use bun.", totalBytes: 8, shownBytes: 8 },
      createProvider: (model) => {
        models.push(model);
        return provider;
      },
    });
    await waitFor(s.screen, (rows) => rows.some((r) => r.includes("sk anything")));
    expect(s.stdin.rawMode).toBe(true);

    s.stdin.send("/model deepseek-chat\r");
    await Bun.sleep(20);
    expect(models).toEqual([MODEL, "deepseek-chat"]);

    await s.ask("update hello.txt");
    await s.ask("and confirm");
    s.stdin.send("/help\r");
    await Bun.sleep(20);

    const all = await allLines(s.screen);
    const joined = all.join("\n");
    const raw = s.raw.join("");
    expect(joined).toContain(`Sift · ${MODEL}`);
    expect(joined).toContain("[Context] AGENTS.md");
    expect(joined).toContain("Switched model to deepseek-chat");
    expect(joined).toContain("│ Let me inspect hello.txt first.");
    expect(raw).toContain("\x1b[2;3;38;5;245mLet me inspect hello.txt first.");
    expect(joined).toContain("✓ read_file hello.txt");
    expect(joined).toContain("edited hello.txt:1");
    expect(joined).toContain("- hello world");
    expect(joined).toContain("+ hello sift");
    expect(raw).toContain("\x1b[48;2;18;54;32m");
    expect(raw).toContain("\x1b[48;2;64;22;28m");
    expect(raw).toContain(`\x1b]8;;file://${path.join(dir, "hello.txt")}\x07`);
    expect(raw).toContain("\x1b[48;5;236;38;5;215mbun test\x1b[0m");
    expect(joined).toContain("Updated it. Run bun test to verify.");
    expect(joined).toContain("❯ and confirm");
    expect(joined).toContain("Follow-up confirmed.");
    expect(joined).toContain("/thinking");
    expect(await Bun.file(path.join(dir, "hello.txt")).text()).toBe("hello sift\n");

    const followUp = provider.requests[3]?.messages ?? [];
    expect(followUp.at(-1)).toEqual({ role: "user", content: "and confirm" });
    expect(followUp.some((m) => m.role === "assistant" && m.content?.includes("Updated it"))).toBe(
      true,
    );

    expect(await s.exit()).toBe(0);
    expect(s.stdin.rawMode).toBe(false);
  });

  test("streamed paragraphs keep the footer on the last row and a blank line between them", async () => {
    const paragraphs = [words(1, 30), words(31, 30), words(61, 30)].map((p) => p.join(" "));
    const reply = paragraphs.join("\n\n");
    const s = startSession({
      dir: tempDir(),
      cols: 60,
      rows: 12,
      provider: new PacedProvider([{ chunks: chunked(reply, 24) }]),
      record: true,
    });
    await s.ask("go");
    const frames = await Promise.all(s.frames);

    const firstFull = frames.findIndex((frame) => frame.length > 12);
    expect(firstFull).toBeGreaterThanOrEqual(0);
    for (const frame of frames.slice(firstFull)) {
      expect(frame.at(-1)).toEndWith(`${MODEL} · thinking`);
    }

    const all = await allLines(s.screen);
    const lastOfFirst = all.findLastIndex((l) => l.includes("w0030"));
    expect(all[lastOfFirst + 1]).toBe("");
    expect(all[lastOfFirst + 2]).toStartWith("  w0031");
    const lastOfSecond = all.findLastIndex((l) => l.includes("w0060"));
    expect(all[lastOfSecond + 1]).toBe("");
    expect(all[lastOfSecond + 2]).toStartWith("  w0061");
    expectWordsNeverVanish(frames);
    await s.exit();
  });

  test("wrapped inline code and bash commands shade only their own text, streaming and redrawn", async () => {
    const bash = defineTool({
      name: "bash",
      description: "Run a command.",
      args: z.object({ command: z.string() }),
      execute: async () => "ok",
    });
    const command = "printf alpha beta gamma delta epsilon zeta eta theta iota kappa";
    const code = "stock <= threshold && stock > 0 && !discontinued";
    const reply = `- both cases pass silently and poison it, which filters rows on \`${code}\` w0001`;
    const s = startSession({
      dir: tempDir(),
      cols: 60,
      rows: 24,
      registry: createRegistry([bash]),
      provider: new PacedProvider([
        { reply: calls(toolCall("c1", "bash", { command })) },
        { chunks: chunked(reply, 6) },
      ]),
      record: true,
    });

    await s.ask("go");
    for (const row of (await Promise.all(s.shaded)).flat()) expect(row).toBe(row.trim());
    const streamed = await shadedText(s.screen);
    expect(streamed).toHaveLength(4);
    expect(streamed.join(" ")).toBe(`${command} ${code}`);

    s.resize(60, 23);
    await waitFor(s.screen, () => s.raw.at(-1)?.includes("\x1b[3J") === true);
    expect(await shadedText(s.screen)).toEqual(streamed);
    await s.exit();
  });

  test("every line of a multi-line error is indented under the first", async () => {
    const provider: Provider = {
      async *stream() {
        await Bun.sleep(20);
        yield { type: "text_delta", text: "partial" };
        throw new Error("upstream failed\ntry again later");
      },
    };
    const s = startSession({ dir: tempDir(), cols: 60, rows: 12, provider });
    await s.ask("go");
    const all = await allLines(s.screen);
    const first = all.findIndex((l) => l.includes("upstream failed"));
    expect(all[first]).toStartWith("  ✗ ");
    expect(all[first + 1]).toBe("    try again later");
    await s.exit();
  });

  test("a single list item longer than 14 rows never vanishes while still streaming", async () => {
    const reply = `- ${words(1, 160).join(" ")}`;
    const s = startSession({
      dir: tempDir(),
      cols: 60,
      rows: 12,
      provider: new PacedProvider([{ chunks: chunked(reply, 30) }]),
      record: true,
    });
    await s.ask("go");
    const frames = await Promise.all(s.frames);
    expectWordsNeverVanish(frames);
    const all = await allLines(s.screen);
    expect(all.filter((l) => HAS_TOKEN.test(l)).length).toBeGreaterThan(14);
    expectRenderedReply(s.dir, all, reply, 60);
    await s.exit();
  });

  test("setext heading underlines (--- and ===) update the preceding line in place", async () => {
    const reply = `${words(1, 40).join(" ")}\n\nSection title\n---\n\nBody w0041.\n\nOther title\n===\n\nEnd w0042.`;
    const chunks = [
      reply.slice(0, reply.indexOf("\n---")),
      "\n-",
      "--",
      reply.slice(reply.indexOf("\n---") + 4, reply.indexOf("\n===")),
      "\n==",
      reply.slice(reply.indexOf("\n===") + 3),
    ];
    const s = startSession({
      dir: tempDir(),
      cols: 60,
      rows: 12,
      provider: new PacedProvider([{ chunks }], 40),
      record: true,
    });
    await s.ask("go");
    const all = await allLines(s.screen);
    expect(all.filter((l) => l.includes("Section title"))).toEqual(["  ▸ Section title"]);
    expect(all.filter((l) => l.includes("Other title"))).toEqual(["  ▌ Other title"]);
    expect(all.some((l) => /^\s*(-{2,}|={2,})\s*$/.test(l))).toBe(false);
    expectWordsNeverVanish(await Promise.all(s.frames));
    expectRenderedReply(s.dir, all, reply, 60);
    await s.exit();
  });

  test("table separator row updates header row in place without leaving raw pipes behind", async () => {
    const reply = `${words(1, 30).join(" ")}\n\n| Name | Qty |\n|:--|--:|\n| apple | 3 |\n| pear | 10 |\n\nDone w0031.`;
    const s = startSession({
      dir: tempDir(),
      cols: 60,
      rows: 12,
      provider: new PacedProvider([{ chunks: chunked(reply, 9) }], 15),
      record: true,
    });
    await s.ask("go");
    const all = await allLines(s.screen);
    expect(all.some((l) => l.includes("|"))).toBe(false);
    expect(all.filter((l) => l.includes("Name"))).toEqual(["  Name  │ Qty"]);
    expect(all).toContain("  apple │   3");
    expect(all).toContain("  pear  │  10");
    expectWordsNeverVanish(await Promise.all(s.frames));
    expectRenderedReply(s.dir, all, reply, 60);
    await s.exit();
  });

  test("fenced code block preserves language header, streams >14 rows without vanishing, and closes cleanly", async () => {
    const code = words(1, 30)
      .map((w) => `const ${w} = "${"x".repeat(70)}";`)
      .join("\n");
    const reply = `Here is the fix:\n\n\`\`\`ts\n${code}\n\`\`\`\n\nAfter w0031.`;
    const s = startSession({
      dir: tempDir(),
      cols: 60,
      rows: 12,
      provider: new PacedProvider([{ chunks: chunked(reply, 40) }]),
      record: true,
    });
    await s.ask("go");
    const frames = await Promise.all(s.frames);
    expectWordsNeverVanish(frames);
    const all = await allLines(s.screen);
    expect(all.filter((l) => l.includes("╭─ ts"))).toEqual(["  ╭─ ts"]);
    expect(all.filter((l) => l.startsWith("  ╰──"))).toHaveLength(1);
    expect(all.some((l) => l.includes("```"))).toBe(false);
    for (const line of all.filter((l) => l.startsWith("  │ "))) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(58);
    }
    expect(all.findIndex((l) => l.includes("After w0031"))).toBeGreaterThan(
      all.findIndex((l) => l.startsWith("  ╰──")),
    );
    expectRenderedReply(s.dir, all, reply, 60);
    await s.exit();
  });

  test("tight list followed by blank line and more items does not corrupt earlier lines", async () => {
    const items = (from: number) => `- ${words(from, 12).join(" ")}\n`;
    const reply = `${items(1)}${items(13)}${items(25)}\n${items(37)}${items(49)}\nTail w0061.`;
    const s = startSession({
      dir: tempDir(),
      cols: 60,
      rows: 12,
      provider: new PacedProvider([{ chunks: chunked(reply, 11) }]),
      record: true,
    });
    await s.ask("go");
    expectWordsNeverVanish(await Promise.all(s.frames));
    const all = await allLines(s.screen);
    expect(all.filter((l) => l.startsWith("  • "))).toHaveLength(5);
    expectRenderedReply(s.dir, all, reply, 60);
    await s.exit();
  });

  test("nested list after a long parent item ignores transient setext dash without corrupting scrollback", async () => {
    const parent = `- ${words(1, 60).join(" ")}`;
    const reply = `${parent}\n  - ${words(61, 8).join(" ")}\n  - ${words(69, 8).join(" ")}\n- ${words(77, 6).join(" ")}`;
    const chunks = [`${parent}\n  -`, ...chunked(reply.slice(parent.length + 4), 12)];
    const s = startSession({
      dir: tempDir(),
      cols: 60,
      rows: 12,
      provider: new PacedProvider([{ chunks }], 40),
      record: true,
    });
    await s.ask("go");
    expectWordsNeverVanish(await Promise.all(s.frames));
    const all = await allLines(s.screen);
    expect(all.some((l) => l.includes("▸"))).toBe(false);
    expect(all.find((l) => l.includes("w0061"))).toStartWith("    • w0061");
    expectRenderedReply(s.dir, all, reply, 60);
    await s.exit();
  });

  test("multi-row inline spans do not leave raw markers or drop words when closing delimiter shifts wrapping", async () => {
    const reply = `Intro ${words(1, 5).join(" ")} **${words(6, 30).join(" ")}** then *${words(36, 20).join(" ")}* and \`${words(56, 6).join(" ")}\` end ${words(62, 3).join(" ")}.`;
    const s = startSession({
      dir: tempDir(),
      cols: 60,
      rows: 12,
      provider: new PacedProvider([{ chunks: chunked(reply, 7) }]),
      record: true,
    });
    await s.ask("go");
    expectWordsNeverVanish(await Promise.all(s.frames));
    const all = await allLines(s.screen);
    expect(all.some((l) => /[*`]/.test(l))).toBe(false);
    expectRenderedReply(s.dir, all, reply, 60);
    await s.exit();
  });

  test("toggling between fullscreen and docked IDE sizes leaves exactly 2 dividers, zero trailing blank rows below the footer, and re-wraps prose with symmetric 2-col left/right padding", async () => {
    const paragraphs = Array.from({ length: 10 }, (_, i) => words(i * 200 + 1, 200).join(" "));
    const reply = paragraphs.join("\n\n");
    const s = startSession({
      dir: tempDir(),
      cols: 180,
      rows: 45,
      provider: new ScriptedProvider([{ chunks: [reply], reply: text(reply) }]),
    });
    await s.ask("go");

    const check = async (cols: number, rows: number) => {
      const visible = await s.screen.visible();
      expect(visible).toHaveLength(rows);
      expect(visible.filter(isDivider)).toHaveLength(2);
      expect(visible.at(-1)).toEndWith(`${MODEL} · thinking`);
      const all = await allLines(s.screen);
      const prose = all.filter((l) => HAS_TOKEN.test(l));
      for (const line of prose) {
        expect(line).toMatch(/^ {2}w/);
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(cols - 2);
      }
      expect([...(all.join(" ").match(TOKEN) ?? [])]).toEqual(words(1, 2000));
      expectRenderedReply(s.dir, all, reply, cols);
    };

    await check(180, 45);
    for (const [cols, rows] of [
      [125, 20],
      [180, 45],
      [125, 20],
    ] as const) {
      s.resize(cols, rows);
      await Bun.sleep(80);
      await check(cols, rows);
    }
    await s.exit();
  });

  test("resizing mid-stream while a long markdown block is streaming re-wraps cleanly without dropping or duplicating words", async () => {
    const reply = [
      words(1, 80).join(" "),
      `- ${words(81, 60).join(" ")}`,
      words(141, 80).join(" "),
    ].join("\n\n");
    const s = startSession({
      dir: tempDir(),
      cols: 80,
      rows: 16,
      provider: new PacedProvider([{ chunks: chunked(reply, 20) }], 8),
      record: true,
    });
    await s.send("go");
    await waitFor(s.screen, (rows) => rows.some((r) => r.includes("w0030")));
    s.resize(50, 16);
    await waitFor(s.screen, (rows) => rows.some((r) => r.includes("w0100")));
    s.resize(90, 20);
    await waitFor(s.screen, (rows) => !rows.some(isBusyRow));
    await Bun.sleep(80);

    expectWordsNeverVanish(await Promise.all(s.frames));
    const all = await allLines(s.screen);
    expect([...(all.join(" ").match(TOKEN) ?? [])]).toEqual(words(1, 220));
    for (const line of all.filter((l) => HAS_TOKEN.test(l))) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(88);
    }
    expectRenderedReply(s.dir, all, reply, 90);
    const visible = await s.screen.visible();
    expect(visible.filter(isDivider)).toHaveLength(2);
    expect(visible.at(-1)).toEndWith(`${MODEL} · thinking`);
    await s.exit();
  });
});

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
