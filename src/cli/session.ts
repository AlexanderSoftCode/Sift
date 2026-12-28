import type { AgentEvent, RunEnd } from "../agent/events";
import { DEFAULT_MAX_RUN_TOKENS, DEFAULT_MAX_TURNS, runAgent } from "../agent/loop";
import type { Message, Provider, Usage } from "../provider/types";
import { addUsage, ZERO_USAGE } from "../provider/types";
import { ReadTracker } from "../tools/read_tracker";
import type { ToolRegistry } from "../tools/registry";
import type { Workspace } from "../tools/workspace";
import type { Recorder } from "../trace/recorder";
import { buildContextMessage, type ContextFile } from "./context";
import { SYSTEM_PROMPT } from "./prompt";
import type { ProviderSet, Selection } from "./providers";

interface SessionOptions {
  readonly recorder?: Recorder;
  readonly workspace: Workspace;
  readonly registry: ToolRegistry;
  readonly providers: Pick<ProviderSet, "create" | "activate">;
  readonly initial: Selection;
  readonly contextFile?: ContextFile;
  readonly date: string;
  readonly maxTurns?: number;
  readonly maxRunTokens?: number;
}

export class Session {
  readonly maxTurns: number;
  readonly maxRunTokens: number;
  private readonly reads = new ReadTracker();
  private messages: readonly Message[] = [];
  private controller: AbortController | undefined;
  private current: Selection;
  private switching = false;
  private provider: Provider;
  private totals: Usage = ZERO_USAGE;

  constructor(private readonly opts: SessionOptions) {
    this.current = opts.initial;
    this.maxTurns = opts.maxTurns ?? DEFAULT_MAX_TURNS;
    this.maxRunTokens = opts.maxRunTokens ?? DEFAULT_MAX_RUN_TOKENS;
    this.provider = opts.providers.create(this.current);
  }

  get workspaceRoot() {
    return this.opts.workspace.root;
  }
  get contextFile() {
    return this.opts.contextFile;
  }
  get model() {
    return this.current.model;
  }
  get selection() {
    return this.current;
  }
  get usage(): Readonly<Usage> {
    return this.totals;
  }
  get turnCount() {
    return this.messages.filter((m) => m.role === "user").length;
  }
  get busy() {
    return this.switching || this.controller !== undefined;
  }

  private requireIdle() {
    if (this.busy) throw new Error("Session is busy");
  }

  private applySelection(next: Selection, provider: Provider) {
    const previous = this.current;
    this.current = next;
    this.provider = provider;
    if (
      previous.provider !== next.provider ||
      previous.model !== next.model ||
      previous.effort !== next.effort
    ) {
      this.opts.recorder?.select(next);
    }
  }

  async select(next: Selection, save?: () => Promise<void>) {
    this.requireIdle();
    if (!save && next.provider === this.current.provider) {
      this.applySelection(next, this.opts.providers.create(next));
      return;
    }
    this.switching = true;
    try {
      const provider = this.opts.providers.create(next);
      await save?.();
      const notice =
        next.provider === this.current.provider
          ? undefined
          : await this.opts.providers.activate(next.provider);
      this.applySelection(next, provider);
      return notice;
    } finally {
      this.switching = false;
    }
  }

  clear() {
    this.requireIdle();
    this.messages = [];
    this.reads.clear();
    this.opts.recorder?.clear();
  }

  cancel() {
    this.controller?.abort();
  }

  async submit(prompt: string, emit?: (event: AgentEvent) => void): Promise<RunEnd> {
    this.requireIdle();
    const controller = new AbortController();
    this.controller = controller;
    try {
      const messages = this.promptMessages(prompt);
      this.opts.recorder?.start(messages, this.current);
      const result = await runAgent({
        provider: this.provider,
        registry: this.opts.registry,
        ctx: { ws: this.opts.workspace, reads: this.reads },
        messages: [...this.messages, ...messages],
        signal: controller.signal,
        maxTurns: this.maxTurns,
        maxRunTokens: this.maxRunTokens,
        emit: (event) => {
          this.opts.recorder?.record(event);
          if (event.type === "turn_end" && event.agentId === "0") {
            this.totals = addUsage(this.totals, event.usage);
          }
          emit?.(event);
        },
      }).catch((error: unknown) => {
        this.opts.recorder?.rollback();
        throw error;
      });
      this.messages = result.messages;
      return result;
    } finally {
      this.controller = undefined;
    }
  }

  private promptMessages(prompt: string): Message[] {
    if (this.messages.length) return [{ role: "user", content: prompt }];
    const content = buildContextMessage(
      this.contextFile,
      {
        os: `${process.platform} ${process.arch}`,
        workspace: this.workspaceRoot,
        date: this.opts.date,
        mode: "interactive",
      },
      prompt,
    );
    return [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content },
    ];
  }
}
