import type { Completion, Message, ProviderEvent, Usage } from "../provider/types";
import type { DispatchError, FileChange } from "../tools/registry";

export type RunEnd =
  | { readonly kind: "done" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "error"; readonly reason: "provider"; readonly cause: unknown }
  | { readonly kind: "error"; readonly reason: "empty_reply" }
  | { readonly kind: "error"; readonly reason: "tool_crash"; readonly cause: unknown }
  | { readonly kind: "error"; readonly reason: "content_filter" }
  | { readonly kind: "turn_limit" }
  | { readonly kind: "token_limit" }
  | { readonly kind: "output_limit" }
  | { readonly kind: "context_limit" };

export type RunResult = RunEnd & {
  readonly messages: readonly Message[];
  readonly usage: Usage;
};

export type ToolEndError = DispatchError | "truncated" | "not_run" | "interrupted" | "internal";

export type AgentEventBody =
  | Extract<ProviderEvent, { type: "attempt_end" }>
  | { readonly type: "agent_start" }
  | { readonly type: "agent_end"; readonly result: RunResult }
  | { readonly type: "turn_start"; readonly turn: number }
  | { readonly type: "turn_end"; readonly turn: number; readonly usage: Usage }
  | { readonly type: "reasoning_delta"; readonly text: string }
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "message_append"; readonly message: Message }
  | ({ readonly type: "message_end" } & Completion)
  | {
      readonly type: "tool_start";
      readonly callId: string;
      readonly name: string;
      readonly args: string;
    }
  | {
      readonly type: "tool_end";
      readonly callId: string;
      readonly content: string;
      readonly error?: ToolEndError;
      readonly change?: FileChange;
    };

export type AgentEvent = AgentEventBody & {
  readonly agentId: string;
  readonly parentId?: string;
};
