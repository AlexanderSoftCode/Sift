import { z } from "zod";
import { APIError } from "./errors";
import { errorFromStreamEvent } from "./retry";
import {
  type AssistantMessage,
  type Completion,
  callUsage,
  type FinishReason,
  type TokenCounts,
  type ToolCall,
} from "./types";

const ToolCallDelta = z.object({
  index: z.number().nullish(),
  id: z.string().nullish(),
  function: z
    .object({
      name: z.string().nullish(),
      arguments: z.string().nullish(),
    })
    .nullish(),
});
type ToolCallDelta = z.infer<typeof ToolCallDelta>;

const Chunk = z.object({
  model: z.string().nullish(),
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullish(),
            reasoning_content: z.string().nullish(),
            tool_calls: z.array(ToolCallDelta).nullish(),
          })
          .nullish(),
        finish_reason: z.string().nullish(),
      }),
    )
    .nullish(),
  usage: z
    .looseObject({
      prompt_tokens: z.number().nullish(),
      completion_tokens: z.number().nullish(),
      prompt_tokens_details: z
        .looseObject({
          cached_tokens: z.number().nullish(),
          cache_write_tokens: z.number().nullish(),
        })
        .nullish(),
      prompt_cache_hit_tokens: z.number().nullish(),
    })
    .nullish(),
});

interface PendingCall {
  id?: string;
  name?: string;
  arguments: string;
}

export interface PushDelta {
  readonly text?: string;
  readonly reasoning?: string;
}

export class StreamAssembler {
  private content = "";
  private reasoning = "";
  private finishReason?: FinishReason;
  private readonly calls: PendingCall[] = [];
  private readonly byIndex = new Map<number, PendingCall>();
  private readonly byId = new Map<string, PendingCall>();
  private last?: PendingCall;
  private model?: string;
  private rawUsage?: Completion["rawUsage"];
  private counts: Partial<TokenCounts> = {};

  get usage() {
    return callUsage(this.counts);
  }

  get hasOutput() {
    return !!(this.content || this.reasoning || this.calls.length);
  }

  push(raw: unknown): string | undefined {
    return this.pushDelta(raw).text;
  }

  pushDelta(raw: unknown): PushDelta {
    const error = typeof raw === "object" && raw !== null && "error" in raw && raw.error;
    const parsed = Chunk.safeParse(raw);
    if (error && !parsed.success) throw errorFromStreamEvent(error);
    if (!parsed.success) throw invalidStream("a chunk did not have the expected shape");
    const chunk = parsed.data;

    if (chunk.model) this.model = chunk.model;
    const u = chunk.usage;
    if (u) {
      this.rawUsage = u;
      this.counts = {
        inputTokens: u.prompt_tokens ?? this.counts.inputTokens,
        outputTokens: u.completion_tokens ?? this.counts.outputTokens,
        cacheReadTokens:
          u.prompt_tokens_details?.cached_tokens ??
          u.prompt_cache_hit_tokens ??
          this.counts.cacheReadTokens,
        cacheWriteTokens:
          u.prompt_tokens_details?.cache_write_tokens ?? this.counts.cacheWriteTokens,
      };
    }

    if (error) throw errorFromStreamEvent(error);
    let visible = "";
    let thought = "";
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta;
      if (delta?.content) {
        this.content += delta.content;
        visible += delta.content;
      }
      if (delta?.reasoning_content) {
        this.reasoning += delta.reasoning_content;
        thought += delta.reasoning_content;
      }
      for (const tc of delta?.tool_calls ?? []) this.pushToolCall(tc);
      if (choice.finish_reason) this.finishReason = toFinishReason(choice.finish_reason);
    }

    return {
      ...(visible !== "" ? { text: visible } : {}),
      ...(thought !== "" ? { reasoning: thought } : {}),
    };
  }

  finish(): Completion {
    if (!this.finishReason) {
      throw new APIError(
        "network",
        `the model stream ended without a finish reason after ${this.content.length} characters and ${this.calls.length} tool calls`,
        { code: "stream_truncated" },
      );
    }

    const toolCalls = this.calls.map((call, i): ToolCall => {
      if (!call.id) throw invalidStream(`tool call ${i + 1} has no id`);
      if (!call.name) throw invalidStream(`tool call ${call.id} has no name`);
      return {
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      };
    });

    const message: AssistantMessage = {
      role: "assistant",
      content: this.content || null,
      ...(this.reasoning ? { reasoning_content: this.reasoning } : {}),
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    };
    return {
      message,
      finishReason: this.finishReason,
      usage: this.usage,
      model: this.model,
      rawUsage: this.rawUsage,
    };
  }

  private pushToolCall(tc: ToolCallDelta): void {
    const call = this.route(tc);

    if (tc.id) {
      call.id = tc.id;
      this.byId.set(tc.id, call);
    }
    if (tc.index != null) this.byIndex.set(tc.index, call);
    if (tc.function?.name) call.name = tc.function.name;
    if (tc.function?.arguments) call.arguments += tc.function.arguments;
    this.last = call;
  }

  private route(tc: ToolCallDelta): PendingCall {
    if (tc.id) {
      const known = this.byId.get(tc.id);
      if (known) return known;
    }
    if (tc.index != null) {
      const atIndex = this.byIndex.get(tc.index);
      if (atIndex && (!tc.id || !atIndex.id)) return atIndex;
      return this.newCall();
    }
    if (tc.id) return this.newCall();
    if (this.last) return this.last;
    throw invalidStream("a tool call delta had neither an index nor an id");
  }

  private newCall(): PendingCall {
    const call: PendingCall = { arguments: "" };
    this.calls.push(call);
    return call;
  }
}

function invalidStream(message: string): APIError {
  return new APIError("server", `invalid model stream: ${message}`, { code: "invalid_stream" });
}

function toFinishReason(wire: string): FinishReason {
  switch (wire) {
    case "stop":
    case "tool_calls":
    case "length":
    case "content_filter":
      return wire;
    default:
      return "other";
  }
}
