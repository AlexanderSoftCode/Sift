import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import type { AgentEvent } from "../agent/events";
import { APIError } from "../provider/errors";
import type { Message, ToolDefinition } from "../provider/types";
import { logChange } from "./changes";
import { runId } from "./paths";
import type { LogRecord } from "./schema";

interface Options {
  dir: string;
  tools: readonly ToolDefinition[];
  scrub: (value: string) => string;
  warn: (message: string) => void;
  now?: () => Date;
  write?: (fd: number, line: string) => number;
  monotonic?: () => number;
}

type SessionRecord = Extract<LogRecord, { type: `session_${string}` }>;
type PickSessionData<T extends SessionRecord> = T extends SessionRecord
  ? Pick<T, "type" | "data">
  : never;
type Selection = Extract<SessionRecord, { type: "session_select" }>["data"];

export interface Recorder {
  readonly failed: boolean;
  start(messages: Message[], selection: Selection): void;
  clear(): void;
  select(selection: Selection): void;
  rollback(): void;
  record(event: AgentEvent): void;
  close(): void;
}

function describeError(error: unknown) {
  if (!(error instanceof Error)) return { name: "Error", message: String(error) };
  const { name, message } = error;
  if (!(error instanceof APIError)) return { name, message };
  const { kind, status, code, retryAfterMs } = error;
  return { name, message, kind, status, code, retryAfterMs };
}

export function createRecorder(opts: Options): Recorder {
  const clock = opts.monotonic ?? (() => performance.now());
  let origin = 0;
  let fd: number | undefined;
  let seq = 0;
  let failed = false;

  function fail() {
    if (failed) return;
    failed = true;
    opts.warn("could not write event log, recording stopped");
  }

  const write = opts.write ?? writeSync;

  function append(record: LogRecord) {
    const json = JSON.stringify(record, (_key, value: unknown) => {
      if (typeof value === "string") return opts.scrub(value);
      // Provider-owned JSON may contain arbitrary keys as well as string values.
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const entries = Object.entries(value);
        if (entries.some(([key]) => opts.scrub(key) !== key)) {
          return Object.fromEntries(entries.map(([key, item]) => [opts.scrub(key), item]));
        }
      }
      return value;
    });
    const line = `${json}\n`;
    if (fd === undefined || write(fd, line) !== Buffer.byteLength(line)) {
      throw new Error("incomplete event log write");
    }
    seq = record.seq;
  }

  function session(record: PickSessionData<SessionRecord>) {
    if (failed || !seq) return;
    try {
      append({ v: 1, seq: seq + 1, elapsedMs: clock() - origin, agentId: "0", ...record });
    } catch {
      fail();
    }
  }

  return {
    get failed() {
      return failed;
    },
    start(messages, selection) {
      if (failed) return;
      if (seq > 0) return session({ type: "session_prompt", data: { messages } });
      try {
        const startedAt = (opts.now?.() ?? new Date()).toISOString();
        origin = clock();
        const dir = path.join(opts.dir, runId(startedAt));
        mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
        mkdirSync(dir, { mode: 0o700 });
        fd = openSync(path.join(dir, "events.jsonl"), "ax", 0o600);
        const toolsHash = createHash("sha256").update(JSON.stringify(opts.tools)).digest("hex");
        const { provider, model, effort } = selection;
        append({
          v: 1,
          seq: 1,
          agentId: "0",
          elapsedMs: 0,
          type: "run_start",
          data: {
            startedAt,
            messages,
            toolsHash,
            provider,
            model,
            effort,
          },
        });
      } catch {
        fail();
      }
    },
    clear() {
      session({ type: "session_clear", data: {} });
    },
    select({ provider, model, effort }) {
      session({ type: "session_select", data: { provider, model, effort } });
    },
    rollback() {
      session({ type: "session_rollback", data: {} });
    },
    record(event) {
      if (failed || event.type === "text_delta" || event.type === "reasoning_delta") return;
      try {
        const { agentId, parentId } = event;
        const meta = {
          v: 1 as const,
          seq: seq + 1,
          elapsedMs: clock() - origin,
          agentId,
          parentId,
        };
        switch (event.type) {
          case "attempt_end": {
            const { attempt, durationMs, firstOutputMs, error, usage } = event;
            append({
              ...meta,
              type: event.type,
              data: {
                attempt,
                durationMs,
                firstOutputMs,
                error: error && describeError(error),
                usage,
              },
            });
            break;
          }
          case "agent_end": {
            const { kind, usage } = event.result;
            const reason = kind === "error" ? event.result.reason : undefined;
            const cause = "cause" in event.result ? describeError(event.result.cause) : undefined;
            append({ ...meta, type: event.type, data: { kind, usage, reason, cause } });
            break;
          }
          case "tool_end": {
            const { callId, content, error, change } = event;
            append({
              ...meta,
              type: event.type,
              data: { callId, content, error, change: change && logChange(change, opts.scrub) },
            });
            break;
          }
          case "agent_start":
            append({ ...meta, type: event.type, data: {} });
            break;
          case "turn_start":
            append({ ...meta, type: event.type, data: { turn: event.turn } });
            break;
          case "turn_end":
            append({ ...meta, type: event.type, data: { turn: event.turn, usage: event.usage } });
            break;
          case "tool_start": {
            const { callId, name, args } = event;
            append({ ...meta, type: event.type, data: { callId, name, args } });
            break;
          }
          case "message_append":
            append({ ...meta, type: event.type, data: { message: event.message } });
            break;
          case "message_end": {
            const { message, finishReason, model, rawUsage } = event;
            append({
              ...meta,
              type: event.type,
              data: { message, finishReason, model, rawUsage },
            });
          }
        }
      } catch {
        fail();
      }
    },
    close() {
      if (fd === undefined) return;
      try {
        closeSync(fd);
      } catch {
        fail();
      }
      fd = undefined;
    },
  };
}
