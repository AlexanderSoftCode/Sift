import type { AgentEvent, RunEnd } from "../agent/events";
import { MAX_TURNS, runAgent } from "../agent/loop";
import type { Message, Provider, Usage } from "../provider/types";
import { ReadTracker } from "../tools/read_tracker";
import type { ToolRegistry } from "../tools/registry";
import type { Workspace } from "../tools/workspace";
import { buildContextMessage, type ContextFile } from "./context";
import { SYSTEM_PROMPT } from "./prompt";
import type { ProviderSet, Selection } from "./providers";

interface SessionOptions {
  readonly workspace: Workspace;
  readonly registry: ToolRegistry;
  readonly providers: Pick<ProviderSet, "create" | "activate">;
  readonly initial: Selection;
  readonly contextFile?: ContextFile;
  readonly date: string;
}

export class Session {
  readonly maxTurns = MAX_TURNS;
  private readonly reads = new ReadTracker();
  private messages: readonly Message[] = [];
  private controller: AbortController | undefined;
  private current: Selection;
  private switching = false;
  private provider: Provider;
  private totals: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };

  constructor(private readonly opts: SessionOptions) {
    this.current = opts.initial;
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

  setModel(model: string) {
    this.requireIdle();
    const previous = this.current;
    this.commit(model === previous.model ? previous : { provider: previous.provider, model });
    return this.current.effort === undefined ? previous.effort : undefined;
  }
  private commit(next: Selection) {
    this.provider = this.opts.providers.create(next);
    this.current = next;
  }
  async select(next: Selection, save?: () => Promise<void>) {
    this.requireIdle();
    if (!save && next.provider === this.current.provider) {
      this.commit(next);
      return;
    }
    this.switching = true;
    try {
      const provider = this.opts.providers.create(next);
      const notice =
        next.provider === this.current.provider
          ? undefined
          : await this.opts.providers.activate(next.provider);
      await save?.();
      this.current = next;
      this.provider = provider;
      return notice;
    } finally {
      this.switching = false;
    }
  }

  clear() {
    this.requireIdle();
    this.messages = [];
    this.reads.clear();
  }

  cancel() {
    this.controller?.abort();
  }

  async submit(prompt: string, emit?: (event: AgentEvent) => void): Promise<RunEnd> {
    this.requireIdle();
    const controller = new AbortController();
    this.controller = controller;
    try {
      const result = await runAgent({
        provider: this.provider,
        registry: this.opts.registry,
        ctx: { ws: this.opts.workspace, reads: this.reads },
        messages: this.nextMessages(prompt),
        signal: controller.signal,
        emit: (event) => {
          if (event.type === "turn_end") {
            this.totals = addUsage(this.totals, event.usage);
          }
          emit?.(event);
        },
      });
      this.messages = result.messages;
      return result;
    } finally {
      this.controller = undefined;
    }
  }

  private nextMessages(prompt: string): Message[] {
    if (this.messages.length) return [...this.messages, { role: "user", content: prompt }];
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

function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  };
}
