import { EventEmitter } from "node:events";
import path from "node:path";
import type { Provider } from "../provider/types";
import { createRegistry, type ToolRegistry } from "../tools/registry";
import { Workspace } from "../tools/workspace";
import type { ContextFile } from "./context";
import { Defaults } from "./defaults";
import { Output } from "./output";
import { Session } from "./session";
import { MemoryStream } from "./test_streams";
import { type InteractiveInput, type InteractiveOptions, runInteractive } from "./tui/interactive";
import { TestScreen } from "./tui/test_screen";

export const MODEL = "test-model";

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
  resume = () => undefined;
  pause = () => undefined;
  setEncoding = () => undefined;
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

export function startSession(opts: SessionOptions) {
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

export function allLines(screen: TestScreen): Promise<string[]> {
  return screen.lines();
}

/** The text on the inline-code background, one entry per row that has any. */
export async function shadedText(screen: TestScreen): Promise<string[]> {
  return (await screen.cells()).flatMap((row) => {
    const cells = row.filter((c) => c.style.includes("bg:236"));
    return cells.length > 0 ? [cells.map((c) => c.char).join("")] : [];
  });
}

export async function waitFor(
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

export function isBusyRow(row: string): boolean {
  return /^ {2}\S (Thinking…|Responding…|\w+:)/.test(row) || row.includes("to interrupt");
}
