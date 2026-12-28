import { z } from "zod";
import type { APIError } from "./errors";

export const ToolCall = z.object({
  id: z.string(),
  type: z.literal("function"),
  function: z.object({
    name: z.string(),
    arguments: z.string(),
  }),
});
export type ToolCall = z.infer<typeof ToolCall>;
// Represents the generic tool definition wire format expected by the LLM API.
// `parameters` accepts any JSON object generated from an args schema.
export const ToolDefinition = z.object({
  type: z.literal("function"),
  function: z.object({
    name: z.string(),
    description: z.string(),
    parameters: z.record(z.string(), z.unknown()),
  }),
});
export type ToolDefinition = z.infer<typeof ToolDefinition>;

const System = z.object({ role: z.literal("system"), content: z.string() });
const User = z.object({ role: z.literal("user"), content: z.string() });
const Assistant = z.object({
  role: z.literal("assistant"),
  content: z.string().nullable(),
  // Local replay identity. Never serialize this field to a provider.
  origin: z.string().optional(),
  reasoning_content: z.string().optional(),
  tool_calls: z.array(ToolCall).optional(),
  responsesItems: z.array(z.unknown()).optional(),
});
const ToolResult = z.object({
  role: z.literal("tool"),
  content: z.string(),
  tool_call_id: z.string(),
});

export const Message = z.discriminatedUnion("role", [System, User, Assistant, ToolResult]);
export type Message = z.infer<typeof Message>;

export type AssistantMessage = Extract<Message, { role: "assistant" }>;

export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "other";

export interface TokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

export interface Usage extends TokenCounts {
  readonly calls: number;
  readonly unknownCalls: number;
  /** True when every contributing report included the field, false when none did. */
  readonly reported: Readonly<Record<keyof TokenCounts, boolean | "partial">>;
}

export function callUsage(counts: Partial<TokenCounts>): Usage {
  const reported = {
    inputTokens: counts.inputTokens != null,
    outputTokens: counts.outputTokens != null,
    cacheReadTokens: counts.cacheReadTokens != null,
    cacheWriteTokens: counts.cacheWriteTokens != null,
  };
  return {
    inputTokens: counts.inputTokens ?? 0,
    outputTokens: counts.outputTokens ?? 0,
    cacheReadTokens: counts.cacheReadTokens ?? 0,
    cacheWriteTokens: counts.cacheWriteTokens ?? 0,
    reported,
    calls: 1,
    unknownCalls: Object.values(reported).some(Boolean) ? 0 : 1,
  };
}

export const UNKNOWN_USAGE = callUsage({});
export const ZERO_USAGE: Usage = { ...UNKNOWN_USAGE, calls: 0, unknownCalls: 0 };

export function addUsage(a: Usage, b: Usage): Usage {
  if (!a.calls && !Object.values(a.reported).some(Boolean)) return b;
  if (!b.calls && !Object.values(b.reported).some(Boolean)) return a;
  const coverage = (key: keyof TokenCounts) =>
    a.reported[key] === b.reported[key] ? a.reported[key] : "partial";
  return {
    calls: a.calls + b.calls,
    unknownCalls: a.unknownCalls + b.unknownCalls,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    reported: {
      inputTokens: coverage("inputTokens"),
      outputTokens: coverage("outputTokens"),
      cacheReadTokens: coverage("cacheReadTokens"),
      cacheWriteTokens: coverage("cacheWriteTokens"),
    },
  };
}

export interface Completion {
  readonly message: AssistantMessage;
  readonly finishReason: FinishReason;
  readonly model?: string;
  readonly rawUsage?: Readonly<Record<string, unknown>>;
}

export interface ModelRequest {
  readonly messages: readonly Message[];
  readonly tools: readonly ToolDefinition[];
}

export type ProviderEvent =
  | {
      readonly type: "attempt_end";
      readonly attempt: number;
      readonly durationMs: number;
      readonly firstOutputMs?: number;
      readonly error?: APIError;
      /** What this attempt reported, or UNKNOWN_USAGE. The turn's total is on `turn_end`. */
      readonly usage: Usage;
    }
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "reasoning_delta"; readonly text: string }
  | ({ readonly type: "done" } & Completion);

export interface Provider {
  stream(req: ModelRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>;
}
