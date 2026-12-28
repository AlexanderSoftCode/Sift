import { APIError } from "../provider/errors";
import type {
  AssistantMessage,
  Message,
  Provider,
  ProviderEvent,
  ToolCall,
  Usage,
} from "../provider/types";
import { addUsage, UNKNOWN_USAGE, ZERO_USAGE } from "../provider/types";
import type { FileChange, ToolContext, ToolRegistry } from "../tools/registry";
import type { AgentEvent, AgentEventBody, RunEnd, RunResult, ToolEndError } from "./events";
import { FifoRwLock } from "./rwlock";

export const DEFAULT_MAX_TURNS = 200;
export const DEFAULT_MAX_RUN_TOKENS = 30_000_000;

export const NOT_RUN = "[cancelled: not run]";
export const INTERRUPTED = "[cancelled: interrupted while running]";

const FILTERED: RunEnd = { kind: "error", reason: "content_filter" };

export function truncatedResult(tool: string): string {
  return `error: ${tool}: not run: the reply reached the output token limit, so the arguments may be cut off; retry with smaller arguments`;
}

export function filteredResult(tool: string): string {
  return `error: ${tool}: not run: the provider's content filter stopped the reply`;
}

export function internalErrorResult(tool: string): string {
  return `error: ${tool}: internal error`;
}

export interface RunOptions {
  readonly provider: Provider;
  readonly registry: ToolRegistry;
  readonly ctx: Omit<ToolContext, "signal">;
  readonly messages: readonly Message[];
  readonly emit: (event: AgentEvent) => void;
  readonly signal?: AbortSignal;
  readonly agentId?: string;
  readonly parentId?: string;
  /** The most model calls the run may make. */
  readonly maxTurns?: number;
  /**
   * Stops the run before a model call once its input (cached included) plus output reaches this.
   * A call's size is known only afterwards, so the last call can overshoot. Calls that report no
   * usage add nothing; the turn limit bounds those.
   */
  readonly maxRunTokens?: number;
}

interface CallOutcome {
  readonly content: string;
  readonly error?: ToolEndError;
  readonly change?: FileChange;
}

interface BatchOutcome {
  readonly outcomes: readonly CallOutcome[];
  readonly crash?: { readonly cause: unknown };
}

export async function runAgent(opts: RunOptions): Promise<RunResult> {
  const { provider, registry } = opts;
  const { maxTurns = DEFAULT_MAX_TURNS, maxRunTokens = DEFAULT_MAX_RUN_TOKENS } = opts;
  const signal = opts.signal ?? new AbortController().signal;
  const ctx: ToolContext = { ...opts.ctx, signal };
  const agentId = opts.agentId ?? "0";
  const ids = opts.parentId === undefined ? { agentId } : { agentId, parentId: opts.parentId };
  const emit = (body: AgentEventBody) => opts.emit({ ...body, ...ids });

  const messages: Message[] = [...opts.messages];
  function append(message: Message) {
    messages.push(message);
    emit({ type: "message_append", message });
  }
  let usage = ZERO_USAGE;

  const finish = (end: RunEnd): RunResult => {
    const result: RunResult = { ...end, messages, usage };
    emit({ type: "agent_end", result });
    return result;
  };

  emit({ type: "agent_start" });

  for (let turn = 1; ; turn++) {
    if (signal.aborted) return finish({ kind: "cancelled" });
    if (turn > maxTurns) return finish({ kind: "turn_limit" });
    if (usage.inputTokens + usage.outputTokens >= maxRunTokens) {
      return finish({ kind: "token_limit" });
    }

    emit({ type: "turn_start", turn });
    let turnUsage = ZERO_USAGE;
    let lastReportMissing = false;
    function countReport(report: Usage | undefined) {
      lastReportMissing = !report || report.unknownCalls > 0;
      if (!report || report.unknownCalls) return;
      // Reports share the one logical call started by this turn.
      turnUsage = turnUsage.unknownCalls
        ? { ...report, calls: 1 }
        : addUsage(turnUsage, { ...report, calls: 0 });
    }
    const endTurn = () => {
      if (lastReportMissing && !turnUsage.unknownCalls) {
        turnUsage = { ...addUsage(turnUsage, UNKNOWN_USAGE), calls: 1 };
      }
      usage = addUsage(usage, turnUsage);
      emit({ type: "turn_end", turn, usage: turnUsage });
    };

    if (signal.aborted) {
      endTurn();
      return finish({ kind: "cancelled" });
    }

    let text = "";
    let done: Extract<ProviderEvent, { type: "done" }> | undefined;
    let discardedUsage: Usage | undefined;
    let emitFailure: { readonly error: unknown } | undefined;
    const forward = (event: Exclude<ProviderEvent, { type: "done" }>) => {
      try {
        emit(event);
      } catch (error) {
        emitFailure = { error };
        throw error;
      }
    };

    turnUsage = UNKNOWN_USAGE;
    try {
      const req = { messages: [...messages], tools: registry.definitions };
      for await (const event of provider.stream(req, signal)) {
        // A successful attempt's usage is on `done`.
        if (event.type === "attempt_end" && event.error) countReport(event.usage);
        if (event.type === "attempt_end") {
          forward(!event.usage && discardedUsage ? { ...event, usage: discardedUsage } : event);
          continue;
        }
        // A completed request can race cancellation. Its reply won't get a message_end.
        if (signal.aborted && event.type === "done") {
          countReport(event.usage);
          discardedUsage = event.usage.unknownCalls ? undefined : { ...event.usage, calls: 0 };
        }
        // Drain buffered output so the cancelled request can still report its attempt.
        if (signal.aborted) continue;
        if (done) throw new Error(`model stream yielded ${event.type} after its final message`);
        if (event.type === "done") {
          done = event;
          continue;
        }
        if (event.type === "text_delta") text += event.text;
        forward(event);
      }
      if (!done && !signal.aborted) throw new Error("model stream ended without a final message");
    } catch (err) {
      if (emitFailure) throw emitFailure.error;
      if (!signal.aborted) {
        endTurn();
        if (err instanceof APIError && err.code === "context_length") {
          return finish({ kind: "context_limit" });
        }
        return finish({ kind: "error", reason: "provider", cause: err });
      }
      done = undefined;
    }
    if (!done) {
      if (text.trim() !== "") append({ role: "assistant", content: text });
      endTurn();
      return finish({ kind: "cancelled" });
    }

    countReport(done.usage);

    const message = withoutEmptyCalls(done.message);
    emit({
      type: "message_end",
      message,
      finishReason: done.finishReason,
      usage: done.usage,
      model: done.model,
      rawUsage: done.rawUsage,
    });

    const calls = message.tool_calls ?? [];
    const filtered = done.finishReason === "content_filter";
    if (calls.length === 0) {
      const empty = !message.content?.trim();
      if (!empty) append(message);
      endTurn();
      if (done.finishReason === "length" || filtered) {
        return finish(filtered ? FILTERED : { kind: "output_limit" });
      }
      if (empty) return finish({ kind: "error", reason: "empty_reply" });
      return finish({ kind: "done" });
    }

    append(message);

    const batch: BatchOutcome =
      done.finishReason === "length"
        ? failUnrun(calls, emit, truncatedResult, "truncated")
        : filtered
          ? failUnrun(calls, emit, filteredResult, "not_run")
          : await runCalls(calls, registry, ctx, signal, emit);

    calls.forEach((call, i) => {
      const outcome = batch.outcomes[i] as CallOutcome;
      append({ role: "tool", tool_call_id: call.id, content: outcome.content });
    });
    endTurn();

    if (batch.crash)
      return finish({ kind: "error", reason: "tool_crash", cause: batch.crash.cause });
    if (filtered) return finish(FILTERED);
  }
}

function withoutEmptyCalls(message: AssistantMessage): AssistantMessage {
  if (message.tool_calls?.length !== 0) return message;
  const { tool_calls: _, ...rest } = message;
  return rest;
}

function failUnrun(
  calls: readonly ToolCall[],
  emit: (body: AgentEventBody) => void,
  content: (tool: string) => string,
  error: ToolEndError,
): BatchOutcome {
  const outcomes = calls.map((call) => {
    const outcome: CallOutcome = { content: content(call.function.name), error };
    emitCall(call, outcome, emit);
    return outcome;
  });
  return { outcomes };
}

async function runCalls(
  calls: readonly ToolCall[],
  registry: ToolRegistry,
  ctx: ToolContext,
  signal: AbortSignal,
  emit: (body: AgentEventBody) => void,
): Promise<BatchOutcome> {
  const lock = new FifoRwLock();
  let crash: { cause: unknown } | undefined;
  let emitFailure: { error: unknown } | undefined;

  const run = async (call: ToolCall): Promise<CallOutcome> => {
    const release = await lock.acquire(
      registry.isParallel(call.function.name) ? "shared" : "exclusive",
    );
    try {
      if (signal.aborted || crash || emitFailure) {
        const outcome: CallOutcome = { content: NOT_RUN, error: "not_run" };
        emitCall(call, outcome, emit);
        return outcome;
      }
      emit({
        type: "tool_start",
        callId: call.id,
        name: call.function.name,
        args: call.function.arguments,
      });
      let outcome: CallOutcome;
      try {
        const result = await registry.dispatch(ctx, call);
        outcome = {
          content: result.content,
          ...(result.error ? { error: result.error } : {}),
          ...(result.change ? { change: result.change } : {}),
        };
      } catch (err) {
        if (signal.aborted) {
          outcome = { content: INTERRUPTED, error: "interrupted" };
        } else {
          crash ??= { cause: err };
          outcome = { content: internalErrorResult(call.function.name), error: "internal" };
        }
      }
      emit({ type: "tool_end", callId: call.id, ...outcome });
      return outcome;
    } catch (error) {
      emitFailure ??= { error };
      throw error;
    } finally {
      release();
    }
  };

  const settled = await Promise.allSettled(calls.map(run));
  if (emitFailure) throw emitFailure.error;
  const outcomes = settled.map((s) => (s as PromiseFulfilledResult<CallOutcome>).value);
  return crash ? { outcomes, crash } : { outcomes };
}

function emitCall(
  call: ToolCall,
  outcome: CallOutcome,
  emit: (body: AgentEventBody) => void,
): void {
  emit({
    type: "tool_start",
    callId: call.id,
    name: call.function.name,
    args: call.function.arguments,
  });
  emit({ type: "tool_end", callId: call.id, ...outcome });
}
