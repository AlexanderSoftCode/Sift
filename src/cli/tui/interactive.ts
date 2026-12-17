import os from "node:os";
import path from "node:path";
import type { AgentEvent, RunEnd } from "../../agent/events";
import { MAX_TURNS, runAgent } from "../../agent/loop";
import type { Message, Provider, Usage } from "../../provider/types";
import type { ReadTracker } from "../../tools/read_tracker";
import type { ToolRegistry } from "../../tools/registry";
import type { Workspace } from "../../tools/workspace";
import { buildContextMessage, type ContextFile } from "../context";
import { type CancelSignal, EXIT, SIGNAL_NUMBERS } from "../exit";
import { keyArg, type Output } from "../output";
import { SYSTEM_PROMPT } from "../prompt";
import type { SignalSource } from "../run";
import {
  createEditorState,
  createPasteState,
  type EditorState,
  type FooterMeta,
  formatTokens,
  type KeyEvent,
  parseKeys,
  reduceEditor,
  renderPromptArea,
  SLASH_COMMANDS,
} from "./editor";
import { sanitizeText } from "./markdown";
import { MainScreen, type TerminalOutput } from "./screen";
import { ansi, fileLink } from "./theme";
import { formatElapsed, type Tone, Transcript, type TranscriptItem } from "./transcript";

export type { TerminalOutput } from "./screen";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_MS = 80;
const FRAME_MS = 33;
const RESIZE_DEBOUNCE_MS = 40;
const BRACKETED_PASTE_ON = "\x1b[?2004h";
const BRACKETED_PASTE_OFF = "\x1b[?2004l";
const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };

export interface InteractiveInput {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
  setEncoding?(encoding: BufferEncoding): unknown;
  on(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  off(event: "data", listener: (chunk: string | Buffer) => void): unknown;
}

export interface InteractiveOptions {
  readonly workspace: Workspace;
  readonly reads: ReadTracker;
  readonly registry: ToolRegistry;
  readonly createProvider: (model: string) => Provider;
  readonly initialModel: string;
  readonly contextFile?: ContextFile;
  readonly date: string;
  readonly out: Output;
  readonly stdout: TerminalOutput;
  readonly stdin: InteractiveInput;
  readonly signals: SignalSource;
  readonly warnings?: readonly string[];
  readonly onResize?: (listener: () => void) => () => void;
}

interface Busy {
  readonly controller: AbortController;
  readonly startedAt: number;
  status: string;
}

export async function runInteractive(opts: InteractiveOptions): Promise<number> {
  const screen = new MainScreen(opts.stdout);
  const transcript = new Transcript(opts.workspace.root);
  const branch = await detectGitBranch(opts.workspace.root);
  const workspaceLabel = formatWorkspacePath(opts.workspace.root);
  const clean = (text: string) => sanitizeText(opts.out.scrub(text));

  let model = opts.initialModel;
  let provider = opts.createProvider(model);
  let showThinking = true;
  let messages: Message[] = [];
  let usage: Usage = ZERO_USAGE;
  let editor: EditorState = createEditorState();
  const paste = createPasteState();
  let busy: Busy | undefined;
  let spinnerFrame = 0;
  let exited = false;
  let exitResolve: ((code: number) => void) | undefined;

  const notice = (tone: Tone, text: string) => transcript.push({ kind: "notice", tone, text });

  const footerMeta = (): FooterMeta => ({
    workspaceLabel,
    workspaceAbs: opts.workspace.root,
    ...(branch ? { branch } : {}),
    model,
    showThinking,
    usage,
    ...(busy ? { hint: "esc or ctrl+c to interrupt" } : {}),
  });

  const frame = (): string[] => {
    const cols = screen.columns;
    const lines = [...transcript.render(cols), ""];
    if (busy) {
      const spin = ansi.accentBold(SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length] as string);
      const elapsed = ansi.muted(formatElapsed(Date.now() - busy.startedAt));
      lines.push(`  ${spin} ${ansi.bright(busy.status)}  ${elapsed}`, "");
    }
    lines.push(...renderPromptArea(editor, footerMeta(), cols).lines);
    return lines;
  };

  let frameTimer: ReturnType<typeof setTimeout> | undefined;
  let lastFrameAt = 0;
  const flush = (full = false) => {
    if (frameTimer) clearTimeout(frameTimer);
    frameTimer = undefined;
    if (exited) return;
    lastFrameAt = Date.now();
    screen.render(frame(), { full });
  };
  const scheduleFrame = () => {
    if (frameTimer || exited) return;
    frameTimer = setTimeout(flush, Math.max(0, FRAME_MS - (Date.now() - lastFrameAt)));
  };

  const finish = (code: number) => {
    if (exited) return;
    exited = true;
    busy?.controller.abort();
    exitResolve?.(code);
  };

  transcript.push({
    kind: "banner",
    model,
    workspaceLabel,
    workspaceAbs: opts.workspace.root,
    ...(branch ? { branch } : {}),
    ...(opts.contextFile ? { contextFile: opts.contextFile } : {}),
  });
  for (const warning of opts.warnings ?? [])
    transcript.push({ kind: "warning", text: clean(warning) });

  if (opts.stdin.isTTY && opts.stdin.setRawMode) opts.stdin.setRawMode(true);
  opts.stdin.setEncoding?.("utf8");
  opts.stdin.resume();
  opts.stdout.write(BRACKETED_PASTE_ON);

  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribeResize = opts.onResize?.(() => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      flush(true);
    }, RESIZE_DEBOUNCE_MS);
  });

  const signalListeners = (["SIGTERM", "SIGHUP"] as CancelSignal[]).map((sig) => {
    const listener = () => finish(128 + SIGNAL_NUMBERS[sig]);
    opts.signals.on(sig, listener);
    return { sig, listener };
  });

  const handleTurn = async (prompt: string) => {
    const controller = new AbortController();
    const turn: Busy = { controller, startedAt: Date.now(), status: "Thinking…" };
    busy = turn;
    transcript.push({ kind: "user", text: clean(prompt) });

    const nextMessages: Message[] =
      messages.length === 0
        ? [
            { role: "system", content: SYSTEM_PROMPT },
            {
              role: "user",
              content: buildContextMessage(
                opts.contextFile,
                {
                  os: `${process.platform} ${process.arch}`,
                  workspace: opts.workspace.root,
                  date: opts.date,
                  mode: "interactive",
                },
                prompt,
              ),
            },
          ]
        : [...messages, { role: "user", content: prompt }];

    const firstItem = transcript.length;
    let reasoning: { index: number; text: string } | undefined;
    let reply: { index: number; markdown: string } | undefined;
    const tools = new Map<string, { name: string; args: string; startedAt: number }>();

    const update = (index: number, item: TranscriptItem) => transcript.replace(index, item);
    const endBlocks = () => {
      reasoning = undefined;
      reply = undefined;
    };

    const onEvent = (event: AgentEvent) => {
      switch (event.type) {
        case "agent_start":
        case "agent_end":
        case "turn_start":
        case "message_end":
          return;
        case "reasoning_delta": {
          turn.status = "Thinking…";
          if (reply) endBlocks();
          if (showThinking) {
            const text = (reasoning?.text ?? "") + clean(event.text);
            const item: TranscriptItem = { kind: "reasoning", text };
            if (reasoning) update(reasoning.index, item);
            else reasoning = { index: transcript.push(item), text };
            reasoning.text = text;
          }
          scheduleFrame();
          return;
        }
        case "text_delta": {
          turn.status = "Responding…";
          reasoning = undefined;
          const markdown = (reply?.markdown ?? "") + clean(event.text);
          const item: TranscriptItem = { kind: "reply", markdown };
          if (reply) update(reply.index, item);
          else reply = { index: transcript.push(item), markdown };
          reply.markdown = markdown;
          scheduleFrame();
          return;
        }
        case "tool_start": {
          endBlocks();
          tools.set(event.callId, { name: event.name, args: event.args, startedAt: Date.now() });
          const arg = keyArg(event.name, event.args);
          turn.status = clean(arg ? `${event.name}: ${arg}` : event.name);
          scheduleFrame();
          return;
        }
        case "tool_end": {
          const info = tools.get(event.callId);
          tools.delete(event.callId);
          if (event.change) {
            transcript.push({ kind: "change", change: event.change });
          } else {
            const name = info?.name ?? "tool";
            const arg = info ? keyArg(info.name, info.args) : undefined;
            const error = event.error
              ? clean(event.content.split("\n", 1)[0] ?? "").replace(/^error: /, "")
              : undefined;
            transcript.push({
              kind: "tool",
              name,
              ...(arg ? { arg: clean(arg) } : {}),
              durationMs: info ? Date.now() - info.startedAt : 0,
              ...(error ? { error } : {}),
            });
          }
          turn.status = "Thinking…";
          scheduleFrame();
          return;
        }
        case "turn_end":
          usage = addUsage(usage, event.usage);
          return;
      }
    };

    const spinner = setInterval(() => {
      spinnerFrame++;
      scheduleFrame();
    }, SPINNER_MS);
    flush();

    try {
      const result = await runAgent({
        provider,
        registry: opts.registry,
        ctx: { ws: opts.workspace, reads: opts.reads },
        messages: nextMessages,
        emit: onEvent,
        signal: controller.signal,
      });
      messages = [...result.messages];
      const end = describeTurnEnd(result, (s) => clean(s));
      if (end) notice(end.tone, end.text);
      else if (transcript.length === firstItem) notice("info", "(done)");
    } catch (err) {
      notice("error", `internal error: ${clean(err instanceof Error ? err.message : String(err))}`);
    } finally {
      clearInterval(spinner);
      busy = undefined;
      flush();
    }
  };

  const handleSlashCommand = (input: string) => {
    const trimmed = input.slice(1).trim();
    const space = trimmed.indexOf(" ");
    const name = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase();
    const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();

    switch (name) {
      case "help": {
        const rows = SLASH_COMMANDS.map((c) => {
          const label = `/${c.name}${c.argHint ? ` ${c.argHint}` : ""}`.padEnd(18, " ");
          return `${ansi.accent(label)} ${ansi.muted(c.description)}`;
        });
        const keys: [string, string][] = [
          ["Tab", "Autocomplete slash command"],
          ["↑ / ↓", "Navigate slash menu or prompt history"],
          ["Esc", "Interrupt running turn or dismiss popup"],
          ["Ctrl+C", "Interrupt turn, clear input, or exit (2×)"],
          ["Ctrl+D", "Exit when input is empty"],
          ["Ctrl+L", "Redraw the screen"],
        ];
        transcript.push({
          kind: "block",
          lines: [
            ansi.bold("Commands"),
            ...rows,
            "",
            ansi.bold("Shortcuts"),
            ...keys.map(
              ([k, d]) => `${ansi.inlineCode(k)}${" ".repeat(Math.max(1, 13 - k.length))}${d}`,
            ),
          ],
        });
        break;
      }
      case "clear":
        messages = [];
        opts.reads.clear();
        notice("ok", "Conversation cleared.");
        break;
      case "model":
        if (arg === "") {
          transcript.push({
            kind: "block",
            lines: [
              `${ansi.muted("Active model:")} ${ansi.accentBold(model)}`,
              `${ansi.muted("Switch with")} ${ansi.inlineCode("/model <name>")}`,
            ],
          });
        } else {
          model = arg;
          provider = opts.createProvider(model);
          notice("ok", `Switched model to ${model}`);
        }
        break;
      case "thinking":
        showThinking = !showThinking;
        notice("ok", `Reasoning display: ${showThinking ? "on" : "off"}`);
        break;
      case "usage": {
        const pct =
          usage.inputTokens > 0
            ? Math.min(100, Math.round((usage.cacheReadTokens / usage.inputTokens) * 100))
            : 0;
        transcript.push({
          kind: "block",
          lines: [
            ansi.bold("Session usage"),
            `${ansi.muted("Input:")}  ${ansi.bright(formatTokens(usage.inputTokens))} (${usage.inputTokens.toLocaleString()})`,
            `${ansi.muted("Output:")} ${ansi.bright(formatTokens(usage.outputTokens))} (${usage.outputTokens.toLocaleString()})`,
            `${ansi.muted("Cached:")} ${ansi.green(`${pct}%`)} (${usage.cacheReadTokens.toLocaleString()} tokens)`,
          ],
        });
        break;
      }
      case "context": {
        const ctx = opts.contextFile
          ? fileLink(path.join(opts.workspace.root, opts.contextFile.name), opts.contextFile.name)
          : ansi.muted("none");
        transcript.push({
          kind: "block",
          lines: [
            `${ansi.muted("Workspace:")} ${fileLink(opts.workspace.root, workspaceLabel)}`,
            ...(branch ? [`${ansi.muted("Branch:")}    ${ansi.bright(branch)}`] : []),
            `${ansi.muted("Context:")}   ${ctx}`,
            `${ansi.muted("Turns:")}     ${ansi.bright(String(messages.filter((m) => m.role === "user").length))}`,
          ],
        });
        break;
      }
      case "exit":
      case "quit":
        finish(EXIT.ok);
        return;
      default:
        notice("error", `Unknown command /${clean(name)} · type /help for commands`);
        break;
    }
    flush();
  };

  const handleKey = (key: KeyEvent) => {
    if (exited) return;
    if (busy) {
      if (key.kind === "ctrl_c" || key.kind === "escape") {
        busy.controller.abort();
        return;
      }
      if (key.kind === "enter" || key.kind === "ctrl_d" || key.kind === "ctrl_l") return;
    }

    const res = reduceEditor(editor, key);
    editor = res.state;
    switch (res.action.type) {
      case "exit":
        finish(EXIT.ok);
        return;
      case "redraw":
        flush(true);
        return;
      case "submit":
        if (res.action.text.startsWith("/")) handleSlashCommand(res.action.text);
        else void handleTurn(res.action.text);
        return;
      case "none":
        flush();
        return;
    }
  };

  const onData = (chunk: string | Buffer) => {
    const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (const key of parseKeys(str, paste)) {
      handleKey(key);
      if (exited) break;
    }
  };

  opts.stdin.on("data", onData);
  flush();

  try {
    return await new Promise<number>((resolve) => {
      exitResolve = resolve;
    });
  } finally {
    if (frameTimer) clearTimeout(frameTimer);
    if (resizeTimer) clearTimeout(resizeTimer);
    screen.finish(transcript.render(screen.columns));
    opts.stdout.write(BRACKETED_PASTE_OFF);
    opts.stdin.off("data", onData);
    unsubscribeResize?.();
    for (const { sig, listener } of signalListeners) opts.signals.off(sig, listener);
    if (opts.stdin.isTTY && opts.stdin.setRawMode) opts.stdin.setRawMode(false);
    opts.stdin.pause();
  }
}

function describeTurnEnd(
  end: RunEnd,
  clean: (s: string) => string,
): { tone: Tone; text: string } | undefined {
  const message = (cause: unknown) => clean(cause instanceof Error ? cause.message : String(cause));
  switch (end.kind) {
    case "done":
      return undefined;
    case "cancelled":
      return { tone: "warn", text: "Interrupted." };
    case "turn_limit":
      return { tone: "warn", text: `Stopped: turn limit reached (${MAX_TURNS} turns).` };
    case "output_limit":
      return { tone: "warn", text: "Stopped: reply reached output token limit." };
    case "context_limit":
      return {
        tone: "warn",
        text: "Stopped: conversation exceeded context window. Use /clear to reset.",
      };
    case "error":
      switch (end.reason) {
        case "provider":
          return { tone: "error", text: `Provider error: ${message(end.cause)}` };
        case "empty_reply":
          return { tone: "error", text: "Model returned an empty reply." };
        case "tool_crash":
          return { tone: "error", text: `Tool crashed: ${message(end.cause)}` };
        case "content_filter":
          return { tone: "error", text: "Stopped by provider content filter." };
      }
  }
}

function formatWorkspacePath(absPath: string): string {
  const home = os.homedir();
  if (home && (absPath === home || absPath.startsWith(`${home}/`))) {
    return `~${absPath.slice(home.length)}`;
  }
  return absPath;
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  };
}

async function detectGitBranch(startDir: string): Promise<string | undefined> {
  let dir = startDir;
  for (let depth = 0; depth < 6; depth++) {
    const head = Bun.file(path.join(dir, ".git", "HEAD"));
    try {
      if (await head.exists()) {
        const text = (await head.text()).trim();
        if (text.startsWith("ref: refs/heads/")) return text.slice("ref: refs/heads/".length);
        return text.length >= 7 ? text.slice(0, 7) : undefined;
      }
    } catch {
      return undefined;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}
