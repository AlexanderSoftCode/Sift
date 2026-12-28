import { z } from "zod";
import { Message } from "../provider/types";

const count = z.number().nonnegative();
const coverage = z.union([z.boolean(), z.literal("partial")]);
const usage = z.object({
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  calls: z.int().nonnegative(),
  unknownCalls: z.int().nonnegative(),
  reported: z.object({
    inputTokens: coverage,
    outputTokens: coverage,
    cacheReadTokens: coverage,
    cacheWriteTokens: coverage,
  }),
});

const envelope = z.object({
  v: z.literal(1),
  seq: z.int().positive(),
  elapsedMs: count,
  agentId: z.string(),
  parentId: z.string().optional(),
});

function record<T extends string, D extends z.ZodType>(type: T, data: D) {
  return envelope.extend({ type: z.literal(type), data });
}

const cause = z.object({
  name: z.string(),
  message: z.string(),
  kind: z.string().optional(),
  status: z.number().optional(),
  code: z.string().optional(),
  retryAfterMs: z.number().optional(),
});

const selection = z.object({
  provider: z.string(),
  model: z.string(),
  effort: z.string().optional(),
});

export const LogRecord = z.discriminatedUnion("type", [
  record(
    "run_start",
    selection.extend({
      startedAt: z.iso.datetime(),
      messages: z.array(Message),
      toolsHash: z.hash("sha256"),
    }),
  ),
  record("session_prompt", z.object({ messages: z.array(Message) })),
  record("session_clear", z.object({})),
  record("session_select", selection),
  record("session_rollback", z.object({})),
  record("agent_start", z.object({})),
  record(
    "attempt_end",
    z.object({
      attempt: z.int().positive(),
      durationMs: count,
      firstOutputMs: count.optional(),
      error: cause.optional(),
      usage: usage.optional(),
    }),
  ),
  record("turn_start", z.object({ turn: z.int().positive() })),
  record(
    "message_end",
    z.object({
      message: Message.refine((m) => m.role === "assistant"),
      finishReason: z.enum(["stop", "tool_calls", "length", "content_filter", "other"]),
      usage,
      model: z.string().optional(),
      rawUsage: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
  record("message_append", z.object({ message: Message })),
  record("tool_start", z.object({ callId: z.string(), name: z.string(), args: z.string() })),
  record(
    "tool_end",
    z.object({
      callId: z.string(),
      content: z.string(),
      error: z
        .enum([
          "unknown_tool",
          "invalid_args",
          "tool_error",
          "truncated",
          "not_run",
          "interrupted",
          "internal",
        ])
        .optional(),
    }),
  ),
  record("turn_end", z.object({ turn: z.int().positive(), usage })),
  record(
    "agent_end",
    z.object({
      kind: z.enum([
        "done",
        "cancelled",
        "error",
        "turn_limit",
        "token_limit",
        "output_limit",
        "context_limit",
      ]),
      reason: z.enum(["provider", "empty_reply", "tool_crash", "content_filter"]).optional(),
      cause: cause.optional(),
      usage,
    }),
  ),
]);
export type LogRecord = z.infer<typeof LogRecord>;
