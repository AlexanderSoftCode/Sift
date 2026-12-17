import type { AgentEvent, RunEnd } from "../agent/events";
import { MAX_TURNS, runAgent } from "../agent/loop";
import type { Message, Provider, Usage } from "../provider/types";
import { ReadTracker } from "../tools/read_tracker";
import type { ToolRegistry } from "../tools/registry";
import type { Workspace } from "../tools/workspace";
import { buildContextMessage, type ContextFile } from "./context";
import { SYSTEM_PROMPT } from "./prompt";

interface SessionOptions {
  readonly workspace: Workspace;
  readonly registry: ToolRegistry;
  readonly createProvider: (model: string) => Provider;
  readonly initialModel: string;
  readonly contextFile?: ContextFile;
  readonly date: string;
}

export class Session {
  readonly maxTurns = MAX_TURNS;
  private readonly reads = new ReadTracker();
  private messages: readonly Message[] = [];
  private controller: AbortController | undefined;
  private currentModel: string;
  private provider: Provider;
  private totals: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };

  constructor(private readonly opts: SessionOptions) {
    this.currentModel = opts.initialModel;
    this.provider = opts.createProvider(this.currentModel);
  }

  get workspaceRoot() {
    return this.opts.workspace.root;
  }
  get contextFile() {
    return this.opts.contextFile;
  }
  get model() {
    return this.currentModel;
  }
  get usage(): Readonly<Usage> {
    return this.totals;
  }
  get turnCount() {
    return this.messages.filter((m) => m.role === "user").length;
  }
  get busy() {
    return this.controller !== undefined;
  }

  private requireIdle() {
    if (this.busy) throw new Error("Session is busy");
  }

  setModel(model: string) {
    this.requireIdle();
    this.provider = this.opts.createProvider(model);
    this.currentModel = model;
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
