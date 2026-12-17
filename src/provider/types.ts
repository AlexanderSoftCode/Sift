import { z } from "zod";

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

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
}

export interface ModelRequest {
  readonly messages: readonly Message[];
  readonly tools: readonly ToolDefinition[];
}

export type ProviderEvent =
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "reasoning_delta"; readonly text: string }
  | {
      readonly type: "done";
      readonly message: AssistantMessage;
      readonly finishReason: FinishReason;
      readonly usage: Usage;
    };

export interface Provider {
  stream(req: ModelRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>;
}
