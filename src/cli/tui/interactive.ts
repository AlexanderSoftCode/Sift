import os from "node:os";
import path from "node:path";
import type { Defaults } from "../defaults";
import { type CancelSignal, EXIT, SIGNAL_NUMBERS, type SignalSource } from "../exit";
import type { Output } from "../output";
import type { ProviderSet } from "../providers";
import type { Session } from "../session";
import {
  cacheHitRate,
  createEditorState,
  createPasteState,
  type EditorState,
  type FooterMeta,
  type KeyEvent,
  parseKeys,
  reduceEditor,
  renderFooter,
  renderPromptArea,
  SLASH_COMMANDS,
} from "./editor";
import { sanitizeText } from "./markdown";
import { MainScreen, type TerminalOutput } from "./screen";
import { SelectionMenu } from "./selection";
import { ansi, fileLink, truncateEnd } from "./theme";
import { formatElapsed, type Tone, Transcript } from "./transcript";
import { createTurnView, describeTurnEnd } from "./turn";

export type { TerminalOutput } from "./screen";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_MS = 80;
const SPINNER_ROW_CHROME = 8;
const FRAME_MS = 33;
const RESIZE_DEBOUNCE_MS = 40;
const BRACKETED_PASTE_ON = "\x1b[?2004h";
const BRACKETED_PASTE_OFF = "\x1b[?2004l";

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
  readonly defaults?: Defaults;
  readonly source?: Pick<ProviderSet, "list" | "listModels" | "metadata">;
  readonly session: Session;
  readonly out: Output;
  readonly stdout: TerminalOutput;
  readonly stdin: InteractiveInput;
  readonly signals: SignalSource;
  readonly warnings?: readonly string[];
  readonly onResize?: (listener: () => void) => () => void;
}

export async function runInteractive(opts: InteractiveOptions): Promise<number> {
  const { session } = opts;
  const screen = new MainScreen(opts.stdout);
  const transcript = new Transcript(session.workspaceRoot);
  const branch = await detectGitBranch(session.workspaceRoot);
  const workspaceLabel = formatWorkspacePath(session.workspaceRoot);
  const clean = (text: string) => opts.out.scrub(sanitizeText(text));

  let showThinking = true;
  let editor: EditorState = createEditorState();
  const paste = createPasteState();
  let pendingTurn: Promise<void> | undefined;
  let busy: ReturnType<typeof createTurnView> | undefined;
  let spinner: ReturnType<typeof setInterval> | undefined;
  let spinnerFrame = 0;
  let exited = false;
  let exitResolve: ((code: number) => void) | undefined;

  const notice = (tone: Tone, text: string) => transcript.push({ kind: "notice", tone, text });

  const footerMeta = (): FooterMeta => ({
    workspaceLabel,
    workspaceAbs: session.workspaceRoot,
    ...(branch ? { branch } : {}),
    model: clean(
      `${session.selection.provider}/${session.model}${session.selection.effort ? ` · effort ${session.selection.effort}` : ""}`,
    ),
    showThinking,
    usage: session.usage,
    ...(busy ? { hint: "esc to interrupt" } : {}),
  });

  const frame = (): string[] => {
    const cols = screen.columns;
    const lines = [...transcript.render(cols), ""];
    if (busy) {
      const spin = ansi.accentBold(SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length] as string);
      const elapsed = formatElapsed(Date.now() - busy.startedAt);
      const room = Math.max(8, cols - SPINNER_ROW_CHROME - Bun.stringWidth(elapsed));
      const status = truncateEnd(ansi.bright(busy.status), room);
      lines.push(`  ${spin} ${status}  ${ansi.muted(elapsed)}`, "");
    }
    if (menu.open) lines.push(...menu.render(cols), ...renderFooter(footerMeta(), cols));
    else lines.push(...renderPromptArea(editor, footerMeta(), cols).lines);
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

  const menu = new SelectionMenu(session, opts.source, clean, notice, flush, opts.defaults);
  const finish = (code: number) => {
    if (exited) return;
    exited = true;
    menu.close();
    session.cancel();
    exitResolve?.(code);
  };

  transcript.push({
    kind: "banner",
    model: clean(session.model),
    workspaceLabel,
    workspaceAbs: session.workspaceRoot,
    ...(branch ? { branch } : {}),
    ...(session.contextFile ? { contextFile: session.contextFile } : {}),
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
    const turn = createTurnView(
      transcript,
      showThinking,
      clean,
      scheduleFrame,
      () => opts.out.redactionOverlap,
    );
    busy = turn;
    transcript.push({ kind: "user", text: clean(prompt) });

    const firstItem = transcript.length;
    spinner = setInterval(() => {
      spinnerFrame++;
      scheduleFrame();
    }, SPINNER_MS);
    flush();

    try {
      const result = await session.submit(prompt, turn.onEvent);
      const end = describeTurnEnd(result, clean, session.maxTurns);
      if (end) notice(end.tone, end.text);
      else if (transcript.length === firstItem) notice("info", "(done)");
    } catch (err) {
      notice("error", `internal error: ${clean(err instanceof Error ? err.message : String(err))}`);
    } finally {
      clearInterval(spinner);
      spinner = undefined;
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
        session.clear();
        notice("ok", "Conversation cleared.");
        break;
      case "model":
        if (!arg) menu.show();
        else void menu.select({ provider: session.selection.provider, model: arg });
        break;
      case "effort":
        if (!arg) menu.show("effort");
        else void menu.setEffort(arg);
        break;
      case "thinking":
        showThinking = !showThinking;
        notice("ok", `Reasoning display: ${showThinking ? "on" : "off"}`);
        break;
      case "usage": {
        const { usage } = session;
        if (!usage.calls) {
          transcript.push({
            kind: "block",
            lines: [ansi.bold("Session usage"), ansi.muted("No model calls yet.")],
          });
          break;
        }
        const pct = cacheHitRate(usage);
        const count = (key: keyof typeof usage.reported) => {
          const reported = usage.reported[key];
          if (!reported) return "unknown";
          return usage[key].toLocaleString() + (reported === "partial" ? " (partial)" : "");
        };
        transcript.push({
          kind: "block",
          lines: [
            ansi.bold("Session usage"),
            `${ansi.muted("Input:")}  ${ansi.bright(count("inputTokens"))}`,
            `${ansi.muted("Output:")} ${ansi.bright(count("outputTokens"))}`,
            `${ansi.muted("Cache read:")} ${count("cacheReadTokens")}${pct === undefined ? "" : ansi.green(` (${pct}%)`)}`,
            `${ansi.muted("Cache write:")} ${count("cacheWriteTokens")}`,
            ...(usage.unknownCalls ? [`Calls without usage: ${usage.unknownCalls}`] : []),
          ],
        });
        break;
      }
      case "context": {
        const ctx = session.contextFile
          ? fileLink(
              path.join(session.workspaceRoot, session.contextFile.name),
              session.contextFile.name,
            )
          : ansi.muted("none");
        transcript.push({
          kind: "block",
          lines: [
            `${ansi.muted("Workspace:")} ${fileLink(session.workspaceRoot, workspaceLabel)}`,
            ...(branch ? [`${ansi.muted("Branch:")}    ${ansi.bright(branch)}`] : []),
            `${ansi.muted("Context:")}   ${ctx}`,
            `${ansi.muted("Turns:")}     ${ansi.bright(String(session.turnCount))}`,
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
    if (menu.open) {
      menu.key(key);
      return;
    }
    if (busy) {
      if (key.kind === "ctrl_c" || key.kind === "escape") {
        session.cancel();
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
        else pendingTurn = handleTurn(res.action.text);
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

  opts.out.onWarning = (message) => {
    transcript.push({ kind: "warning", text: clean(message) });
    scheduleFrame();
  };
  opts.stdin.on("data", onData);
  flush();

  try {
    const code = await new Promise<number>((resolve) => {
      exitResolve = resolve;
    });
    // The CLI closes the recorder on return. Cancellation still emits terminal events.
    await pendingTurn;
    return code;
  } finally {
    opts.out.onWarning = undefined;
    if (spinner) clearInterval(spinner);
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

function formatWorkspacePath(absPath: string): string {
  const home = os.homedir();
  if (home && (absPath === home || absPath.startsWith(`${home}/`))) {
    return `~${absPath.slice(home.length)}`;
  }
  return absPath;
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
