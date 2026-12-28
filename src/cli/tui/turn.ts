import type { AgentEvent, RunEnd } from "../../agent/events";
import { keyArg } from "../output";
import type { Tone, Transcript, TranscriptItem } from "./transcript";

export function createTurnView(
  transcript: Transcript,
  showThinking: boolean,
  clean: (text: string) => string,
  scheduleFrame: () => void,
  overlap: () => number,
) {
  // Only the tail of the previous chunk can join a new delta to form a secret.
  function append(previous: string, delta: string) {
    const split = Math.max(0, previous.length - overlap());
    return previous.slice(0, split) + clean(previous.slice(split) + delta);
  }

  let reasoning: { index: number; text: string } | undefined;
  let reply: { index: number; markdown: string } | undefined;
  const tools = new Map<string, { name: string; args: string; startedAt: number }>();

  const endBlocks = () => {
    reasoning = undefined;
    reply = undefined;
  };

  const turn = {
    startedAt: Date.now(),
    status: "Thinking…",
    onEvent: (event: AgentEvent) => {
      switch (event.type) {
        case "agent_start":
        case "agent_end":
        case "turn_start":
        case "attempt_end":
        case "message_append":
        case "turn_end":
        case "message_end":
          return;
        case "reasoning_delta": {
          turn.status = "Thinking…";
          if (reply) endBlocks();
          if (showThinking) {
            const text = append(reasoning?.text ?? "", event.text);
            const item: TranscriptItem = { kind: "reasoning", text };
            if (reasoning) transcript.replace(reasoning.index, item);
            else reasoning = { index: transcript.push(item), text };
            reasoning.text = text;
          }
          scheduleFrame();
          return;
        }
        case "text_delta": {
          turn.status = "Responding…";
          reasoning = undefined;
          const markdown = append(reply?.markdown ?? "", event.text);
          const item: TranscriptItem = { kind: "reply", markdown };
          if (reply) transcript.replace(reply.index, item);
          else reply = { index: transcript.push(item), markdown };
          reply.markdown = markdown;
          scheduleFrame();
          return;
        }
        case "tool_start": {
          endBlocks();
          tools.set(event.callId, { name: event.name, args: event.args, startedAt: Date.now() });
          const arg = keyArg(event.name, event.args);
          turn.status = clean(arg ? `${event.name}: ${arg}` : event.name);
          scheduleFrame();
          return;
        }
        case "tool_end": {
          const info = tools.get(event.callId);
          tools.delete(event.callId);
          if (event.change) {
            transcript.push({ kind: "change", change: event.change });
          } else {
            const name = info?.name ?? "tool";
            const arg = info ? keyArg(info.name, info.args) : undefined;
            const error = event.error
              ? clean(event.content.split("\n", 1)[0] ?? "").replace(/^error: /, "")
              : undefined;
            transcript.push({
              kind: "tool",
              name,
              ...(arg ? { arg: clean(arg) } : {}),
              durationMs: info ? Date.now() - info.startedAt : 0,
              ...(error ? { error } : {}),
            });
          }
          turn.status = "Thinking…";
          scheduleFrame();
          return;
        }
      }
    },
  };
  return turn;
}

export function describeTurnEnd(
  end: RunEnd,
  clean: (s: string) => string,
  limits: { readonly maxTurns: number; readonly maxRunTokens: number },
): { tone: Tone; text: string } | undefined {
  const message = (cause: unknown) => clean(cause instanceof Error ? cause.message : String(cause));
  switch (end.kind) {
    case "done":
      return undefined;
    case "cancelled":
      return { tone: "warn", text: "Interrupted." };
    case "turn_limit":
      return { tone: "warn", text: `Stopped: turn limit reached (${limits.maxTurns} turns).` };
    case "token_limit":
      return {
        tone: "warn",
        text: `Stopped: run token limit reached (${limits.maxRunTokens.toLocaleString("en-US")} tokens).`,
      };
    case "output_limit":
      return { tone: "warn", text: "Stopped: reply reached output token limit." };
    case "context_limit":
      return {
        tone: "warn",
        text: "Stopped: conversation exceeded context window. Use /clear to reset.",
      };
    case "error":
      switch (end.reason) {
        case "provider":
          return { tone: "error", text: `Provider error: ${message(end.cause)}` };
        case "empty_reply":
          return { tone: "error", text: "Model returned an empty reply." };
        case "tool_crash":
          return { tone: "error", text: `Tool crashed: ${message(end.cause)}` };
        case "content_filter":
          return { tone: "error", text: "Stopped by provider content filter." };
      }
  }
}
