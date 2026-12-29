import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { LocalExecutor } from "../../exec/local";
import { calls, ScriptedProvider, text, toolCall } from "../../provider/scripted";
import type { AssistantMessage, ModelRequest, Provider, ProviderEvent } from "../../provider/types";
import { tempDirs } from "../../test_dir";
import { createTools } from "../../tools/index";
import { createRegistry, defineTool } from "../../tools/registry";
import { resolveRipgrep } from "../../tools/ripgrep";
import { allLines, isBusyRow, MODEL, shadedText, startSession, waitFor } from "../test_session";
import { renderMarkdown } from "./markdown";

const TOKEN = /w\d{4}/g;
const HAS_TOKEN = /w\d{4}/;

const tempDir = tempDirs("sift-tui-");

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
    };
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

function isDivider(row: string): boolean {
  return /^ {2}─{8,}$/.test(row);
}

describe("runInteractive (regression specs)", () => {
  test.concurrent(
    "streams reasoning, colored file diffs, backtick pills, slash commands, and multi-turn history",
    async () => {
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
      await waitFor(s.screen, (rows) =>
        rows.some((r) => r.includes("Switched model to deepseek-chat")),
      );
      expect(models).toEqual([MODEL, "deepseek-chat"]);

      await s.ask("update hello.txt");
      await s.ask("and confirm");
      s.stdin.send("/help\r");
      await waitFor(s.screen, (rows) => rows.some((r) => r.includes("/thinking")));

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
      expect(
        followUp.some((m) => m.role === "assistant" && m.content?.includes("Updated it")),
      ).toBe(true);

      expect(await s.exit()).toBe(0);
      expect(s.stdin.rawMode).toBe(false);
    },
  );

  test.concurrent(
    "streamed paragraphs keep the footer on the last row and a blank line between them",
    async () => {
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
    },
  );

  test.concurrent(
    "wrapped inline code and bash commands shade only their own text, streaming and redrawn",
    async () => {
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
    },
  );

  test.concurrent("every line of a multi-line error is indented under the first", async () => {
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

  test.concurrent(
    "a single list item longer than 14 rows never vanishes while still streaming",
    async () => {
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
    },
  );

  test.concurrent(
    "setext heading underlines (--- and ===) update the preceding line in place",
    async () => {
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
    },
  );

  test.concurrent(
    "table separator row updates header row in place without leaving raw pipes behind",
    async () => {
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
    },
  );

  test.concurrent(
    "fenced code block preserves language header, streams >14 rows without vanishing, and closes cleanly",
    async () => {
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
    },
  );

  test.concurrent(
    "tight list followed by blank line and more items does not corrupt earlier lines",
    async () => {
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
    },
  );

  test.concurrent(
    "nested list after a long parent item ignores transient setext dash without corrupting scrollback",
    async () => {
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
    },
  );

  test.concurrent(
    "multi-row inline spans do not leave raw markers or drop words when closing delimiter shifts wrapping",
    async () => {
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
    },
  );

  test.concurrent(
    "toggling between fullscreen and docked IDE sizes leaves exactly 2 dividers, zero trailing blank rows below the footer, and re-wraps prose with symmetric 2-col left/right padding",
    async () => {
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
    },
  );

  test.concurrent(
    "resizing mid-stream while a long markdown block is streaming re-wraps cleanly without dropping or duplicating words",
    async () => {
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
    },
  );
});
