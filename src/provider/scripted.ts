import type {
  AssistantMessage,
  FinishReason,
  ModelRequest,
  Provider,
  ProviderEvent,
  ToolCall,
  Usage,
} from "./types";
import { UNKNOWN_USAGE } from "./types";

export interface ScriptStep {
  /** Streamed as reasoning_delta events before chunks */
  readonly reasoningChunks?: readonly string[];
  /** Streamed as text_delta events before the step ends */
  readonly chunks?: readonly string[];
  readonly reply?: AssistantMessage;
  /** Defaults to "tool_calls" when the reply has calls, otherwise "stop" */
  readonly finishReason?: FinishReason;
  readonly usage?: Usage;
  /** Thrown after the chunks */
  readonly error?: Error;
  /** After the chunks, wait until the signal aborts */
  readonly hang?: boolean;
}

export type Script = readonly ScriptStep[] | ((index: number, req: ModelRequest) => ScriptStep);

export class ScriptedProvider implements Provider {
  readonly requests: ModelRequest[] = [];

  constructor(private readonly script: Script) {}

  async *stream(req: ModelRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    const index = this.requests.length;
    this.requests.push(structuredClone({ messages: [...req.messages], tools: [...req.tools] }));
    const step = typeof this.script === "function" ? this.script(index, req) : this.script[index];
    if (!step) throw new Error(`ScriptedProvider: no step for request ${index}`);

    for (const text of step.reasoningChunks ?? []) {
      signal.throwIfAborted();
      await Promise.resolve();
      yield { type: "reasoning_delta", text };
    }
    for (const text of step.chunks ?? []) {
      signal.throwIfAborted();
      await Promise.resolve();
      yield { type: "text_delta", text };
    }
    signal.throwIfAborted();

    if (step.hang) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      signal.throwIfAborted();
    }
    if (step.error !== undefined) throw step.error;
    if (!step.reply) return;

    const calls = step.reply.tool_calls ?? [];
    yield {
      type: "done",
      message: step.reply,
      finishReason: step.finishReason ?? (calls.length > 0 ? "tool_calls" : "stop"),
    };
    yield {
      type: "attempt_end",
      attempt: 1,
      durationMs: 0,
      usage: step.usage ?? UNKNOWN_USAGE,
    };
  }
}

export function text(content: string): AssistantMessage {
  return { role: "assistant", content };
}

export function calls(...toolCalls: ToolCall[]): AssistantMessage {
  return { role: "assistant", content: null, tool_calls: toolCalls };
}

export function toolCall(id: string, name: string, args: unknown): ToolCall {
  return {
    id,
    type: "function",
    function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
  };
}
