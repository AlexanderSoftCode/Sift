import { z } from "zod";
import { APIError } from "./errors";
import {
  type OpenAICompatOptions,
  replayOrigin,
  resolveTransport,
  type SSEParser,
  streamSSE,
  type TransportOptions,
} from "./openai";
import { errorFromStreamEvent } from "./retry";
import type {
  FinishReason,
  Message,
  ModelRequest,
  Provider,
  ProviderEvent,
  TokenCounts,
  ToolCall,
} from "./types";
import { callUsage } from "./types";

const ResponseUsageSchema = z.looseObject({
  input_tokens: z.number().nullish(),
  output_tokens: z.number().nullish(),
  input_tokens_details: z
    .looseObject({ cached_tokens: z.number().nullish(), cache_write_tokens: z.number().nullish() })
    .nullish(),
});
type ResponseUsage = z.infer<typeof ResponseUsageSchema>;

const EventEnvelope = z.object({ type: z.string().min(1) });
const DeltaEvent = z.object({ delta: z.string() });
const RefusalDoneEvent = z.object({ refusal: z.string() });
const OutputItemEvent = z.object({
  output_index: z.number(),
  item: z.record(z.string(), z.unknown()),
});
const ArgsDeltaEvent = z.object({ item_id: z.string(), delta: z.string() });
const ArgsDoneEvent = z.object({ item_id: z.string(), arguments: z.string() });
const ResponseEvent = z.object({
  response: z.object({ model: z.string().nullish(), usage: ResponseUsageSchema.nullish() }),
});
const IncompleteEvent = z.object({
  response: z.object({
    model: z.string().nullish(),
    usage: ResponseUsageSchema.nullish(),
    incomplete_details: z.object({ reason: z.string().nullish() }).nullish(),
  }),
});
const FailedEvent = z.object({
  response: z.object({ error: z.unknown().optional() }).optional(),
});

interface FunctionCallItem {
  type: "function_call";
  id?: unknown;
  call_id?: unknown;
  name?: unknown;
  arguments?: unknown;
}

export class ResponsesProvider implements Provider {
  private readonly url: string;
  private readonly transport: Required<TransportOptions>;
  constructor(private readonly opts: OpenAICompatOptions) {
    this.url = `${opts.baseUrl.replace(/\/+$/, "")}/responses`;
    this.transport = resolveTransport(opts);
  }
  async *stream(req: ModelRequest, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
    const instructions = req.messages
      .flatMap((m) => (m.role === "system" ? [m.content] : []))
      .join("\n\n");
    const origin = replayOrigin(this.opts, this.url);
    const input = req.messages.flatMap((m) => toInputItems(m, origin));

    const body = JSON.stringify({
      model: this.opts.model,
      ...(instructions !== "" && { instructions }),
      input,
      ...(req.tools.length > 0
        ? {
            tools: req.tools.map((t) => ({
              type: "function",
              name: t.function.name,
              description: t.function.description,
              parameters: t.function.parameters,
            })),
            parallel_tool_calls: true,
          }
        : {}),
      store: false,
      include: ["reasoning.encrypted_content"],
      stream: true,
      ...(this.opts.effort?.trim() ? { reasoning: { effort: this.opts.effort } } : {}),
    });

    yield* streamSSE(
      this.transport,
      { url: this.url, origin, body, createParser: createResponsesParser },
      signal,
    );
  }
}

function toInputItems(message: Message, origin: string): unknown[] {
  switch (message.role) {
    case "system":
      return [];
    case "user":
      return [
        { type: "message", role: "user", content: [{ type: "input_text", text: message.content }] },
      ];
    case "tool":
      return [
        { type: "function_call_output", call_id: message.tool_call_id, output: message.content },
      ];
    case "assistant": {
      if (
        message.origin === origin &&
        message.responsesItems !== undefined &&
        message.responsesItems.length > 0
      ) {
        return message.responsesItems;
      }
      const items: unknown[] = [];
      if (message.content) {
        items.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: message.content, annotations: [] }],
        });
      }
      for (const call of message.tool_calls ?? []) {
        items.push({
          type: "function_call",
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }
      return items;
    }
  }
}

function createResponsesParser(): SSEParser {
  let text = "";
  let reasoningText = "";
  let sawRefusal = false;
  let refusalOpen = false;
  const items = new Map<number, unknown>();
  const pendingCalls = new Map<string, { callId?: string; args: string; hasDeltas: boolean }>();
  const toolCalls = new Map<number, ToolCall>();
  let model: string | undefined;
  let rawUsage: ResponseUsage | undefined;
  let counts: Partial<TokenCounts> = {};

  function recordResponse(response: z.infer<typeof ResponseEvent>["response"]) {
    if (response.model) model = response.model;
    const usage = response.usage;
    if (!usage) return;
    rawUsage = usage;
    counts = {
      inputTokens: usage.input_tokens ?? counts.inputTokens,
      outputTokens: usage.output_tokens ?? counts.outputTokens,
      cacheReadTokens: usage.input_tokens_details?.cached_tokens ?? counts.cacheReadTokens,
      cacheWriteTokens: usage.input_tokens_details?.cache_write_tokens ?? counts.cacheWriteTokens,
    };
  }

  let finishReason: FinishReason | undefined;

  function appendRefusal(part: string, addPrefix: boolean): ProviderEvent[] {
    if (!part) return [];
    const prefix = addPrefix ? (text === "" ? "[refusal] " : "\n[refusal] ") : "";
    const chunk = prefix + part;
    text += chunk;
    return [{ type: "text_delta", text: chunk }];
  }

  function requirePending(itemId: string) {
    const pending = pendingCalls.get(itemId);
    if (!pending) {
      throw invalidStream(`arguments arrived for unknown item ${itemId}`);
    }
    return pending;
  }

  return {
    get usage() {
      return callUsage(counts);
    },
    get hasOutput() {
      return !!(text || reasoningText || pendingCalls.size || toolCalls.size);
    },
    push(data) {
      const raw = parseJSON(data);
      const envelope = EventEnvelope.safeParse(raw);
      if (!envelope.success) {
        throw invalidStream("an event had no type");
      }
      const { type } = envelope.data;
      switch (type) {
        case "response.created": {
          const created = ResponseEvent.safeParse(raw);
          if (created.success) recordResponse(created.data.response);
          return [];
        }
        case "response.output_text.delta": {
          const event = parseEvent(type, DeltaEvent, raw);
          if (!event.delta) return [];
          text += event.delta;
          return [{ type: "text_delta", text: event.delta }];
        }
        case "response.refusal.delta": {
          const event = parseEvent(type, DeltaEvent, raw);
          if (!event.delta) return [];
          const isStart = !refusalOpen;
          refusalOpen = true;
          sawRefusal = true;
          return appendRefusal(event.delta, isStart);
        }
        case "response.refusal.done": {
          const event = parseEvent(type, RefusalDoneEvent, raw);
          sawRefusal = true;
          if (refusalOpen) {
            refusalOpen = false;
            return [];
          }
          return appendRefusal(event.refusal, true);
        }
        case "response.output_item.added": {
          const event = parseEvent(type, OutputItemEvent, raw);
          if (isFunctionCallItem(event.item)) {
            if (typeof event.item.id !== "string" || event.item.id === "") {
              throw invalidStream(`the tool call at output ${event.output_index} has no id`);
            }
            pendingCalls.set(event.item.id, {
              callId: typeof event.item.call_id === "string" ? event.item.call_id : undefined,
              args: "",
              hasDeltas: false,
            });
          }
          return [];
        }
        case "response.function_call_arguments.delta": {
          const event = parseEvent(type, ArgsDeltaEvent, raw);
          const pending = requirePending(event.item_id);
          if (event.delta) {
            pending.args += event.delta;
            pending.hasDeltas = true;
          }
          return [];
        }
        case "response.function_call_arguments.done": {
          const event = parseEvent(type, ArgsDoneEvent, raw);
          const pending = requirePending(event.item_id);
          if (pending.hasDeltas && pending.args !== event.arguments) {
            throw invalidStream(
              `the arguments of tool call ${pending.callId ?? event.item_id} did not match their deltas`,
            );
          }
          pending.args = event.arguments;
          pending.hasDeltas = true;
          return [];
        }
        case "response.output_item.done": {
          const event = parseEvent(type, OutputItemEvent, raw);
          const outputIndex = event.output_index;
          if (isFunctionCallItem(event.item)) {
            if (
              typeof event.item.call_id !== "string" ||
              event.item.call_id === "" ||
              typeof event.item.name !== "string" ||
              event.item.name === "" ||
              typeof event.item.arguments !== "string"
            ) {
              throw invalidStream(`the tool call at output ${outputIndex} is incomplete`);
            }
            const pending =
              typeof event.item.id === "string" ? pendingCalls.get(event.item.id) : undefined;
            if (pending?.hasDeltas && pending.args !== event.item.arguments) {
              throw invalidStream(
                `the arguments of tool call ${event.item.call_id} did not match their deltas`,
              );
            }
            if (typeof event.item.id === "string") pendingCalls.delete(event.item.id);
            toolCalls.set(outputIndex, {
              id: event.item.call_id,
              type: "function",
              function: { name: event.item.name, arguments: event.item.arguments },
            });
          }
          items.set(outputIndex, event.item);
          return [];
        }
        case "response.completed": {
          const event = parseEvent(type, ResponseEvent, raw);
          recordResponse(event.response);
          finishReason = "stop";
          return "stop";
        }
        case "response.incomplete": {
          const event = parseEvent(type, IncompleteEvent, raw);
          recordResponse(event.response);
          finishReason = incompleteFinishReason(event.response.incomplete_details?.reason);
          return "stop";
        }
        case "response.failed": {
          const event = parseEvent(type, FailedEvent, raw);
          const failed = ResponseEvent.safeParse(raw);
          if (failed.success) recordResponse(failed.data.response);
          throw errorFromStreamEvent(event.response?.error);
        }
        case "error":
          throw errorFromStreamEvent(raw);
        case "response.reasoning_summary_text.delta":
        case "response.reasoning_text.delta": {
          const event = parseEvent(type, DeltaEvent, raw);
          if (!event.delta) return [];
          reasoningText += event.delta;
          return [{ type: "reasoning_delta", text: event.delta }];
        }
        case "response.reasoning_summary_part.added": {
          if (reasoningText === "") return [];
          reasoningText += "\n\n";
          return [{ type: "reasoning_delta", text: "\n\n" }];
        }
      }
      return [];
    },
    finish: () => {
      if (finishReason === undefined) {
        throw new APIError(
          "network",
          `the model stream ended without a finish reason after ${text.length} characters and ${toolCalls.size} tool calls`,
          { code: "stream_truncated" },
        );
      }
      const [unfinished] = pendingCalls;
      if (finishReason === "stop" && unfinished) {
        const [itemId, pending] = unfinished;
        throw invalidStream(`tool call ${pending.callId ?? itemId} never finished`);
      }
      const orderedItems = sortedValues(items);
      const orderedCalls = sortedValues(toolCalls);
      let finalReason = finishReason;
      if (finalReason === "stop") {
        if (sawRefusal) finalReason = "content_filter";
        else if (orderedCalls.length > 0) finalReason = "tool_calls";
      }
      return {
        type: "done",
        message: {
          role: "assistant",
          content: text === "" ? null : text,
          ...(reasoningText !== "" ? { reasoning_content: reasoningText } : {}),
          ...(orderedCalls.length > 0 ? { tool_calls: orderedCalls } : {}),
          ...(orderedItems.length > 0 ? { responsesItems: orderedItems } : {}),
        },
        finishReason: finalReason,
        model,
        rawUsage,
        usage: callUsage(counts),
      };
    },
  };
}

function sortedValues<T>(map: Map<number, T>): T[] {
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value);
}

function parseJSON(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch (err) {
    throw new APIError("server", "invalid model stream: a chunk was not valid JSON", {
      code: "invalid_stream",
      cause: err,
    });
  }
}

function parseEvent<T>(type: string, schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw invalidStream(`a ${type} event did not have the expected shape`);
  }
  return parsed.data;
}

function isFunctionCallItem(item: unknown): item is FunctionCallItem {
  return (
    typeof item === "object" &&
    item !== null &&
    (item as { type?: unknown }).type === "function_call"
  );
}

function invalidStream(detail: string): APIError {
  return new APIError("server", `invalid model stream: ${detail}`, { code: "invalid_stream" });
}

function incompleteFinishReason(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case "max_output_tokens":
      return "length";
    case "content_filter":
      return "content_filter";
    default:
      return "other";
  }
}
