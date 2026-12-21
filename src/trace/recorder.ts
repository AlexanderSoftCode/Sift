import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import type { AgentEvent } from "../agent/events";
import { APIError } from "../provider/errors";
import type { Message, ToolDefinition } from "../provider/types";
import { runId } from "./paths";
import type { LogRecord } from "./schema";

interface Options {
  dir: string;
  root: string;
  tools: readonly ToolDefinition[];
  scrub: (value: string) => string;
  warn: (message: string) => void;
  now?: () => Date;
  write?: (fd: number, line: string) => number;
  monotonic?: () => number;
}

type Selection = Pick<
  Extract<LogRecord, { type: "run_start" }>["data"],
  "provider" | "model" | "effort"
>;

export interface Recorder {
  readonly failed: boolean;
  start(messages: Message[], selection: Selection): void;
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
  const relative = workspaceScrubber(opts.root);
  function scrub(text: string) {
    return relative(opts.scrub(text));
  }

  function append(record: LogRecord) {
    const json = JSON.stringify(record, (_key, value: unknown) => {
      if (typeof value === "string") return scrub(value);
      // Provider-owned JSON may contain arbitrary keys as well as string values.
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const entries = Object.entries(value);
        if (entries.some(([key]) => scrub(key) !== key)) {
          return Object.fromEntries(entries.map(([key, item]) => [scrub(key), item]));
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

  return {
    get failed() {
      return failed;
    },
    start(messages, selection) {
      if (failed || seq > 0) return;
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
          case "agent_end": {
            const { kind, usage } = event.result;
            const reason = kind === "error" ? event.result.reason : undefined;
            const cause = "cause" in event.result ? describeError(event.result.cause) : undefined;
            append({ ...meta, type: event.type, data: { kind, usage, reason, cause } });
            break;
          }
          case "tool_end": {
            // FileChange includes absolute paths and both full file snapshots.
            const { callId, content, error } = event;
            append({ ...meta, type: event.type, data: { callId, content, error } });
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
          case "message_end": {
            const { message, finishReason, usage, model, rawUsage } = event;
            append({
              ...meta,
              type: event.type,
              data: { message, finishReason, usage, model, rawUsage },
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

function workspaceScrubber(root: string) {
  const windows = path.win32.isAbsolute(root) && !path.posix.isAbsolute(root);
  const paths = windows ? path.win32 : path.posix;
  if (root === paths.parse(root).root)
    return (text: string) => text.replaceAll(`Workspace: ${root}\n`, "Workspace: .\n");
  const escaped = JSON.stringify(root).slice(1, -1);
  const forms = new Set([escaped, root]);
  if (windows) forms.add(root.replaceAll("\\", "/"));
  const pattern = Array.from(forms, (form) => RegExp.escape(form)).join("|");
  const boundary = String.raw`(?=$|[\\/\s"'\x60()\[\]{}<>,;:!?#]|\.(?![\w.-]))`;
  // In serialized arguments only a doubled backslash is a separator.
  // A single one may introduce an escaped quote, newline or tab.
  const prefix = new RegExp(`(?:${pattern})${boundary}`, windows ? "gi" : "g");
  if (!windows) return (text: string) => text.replace(prefix, ".");
  const encodedRoot = RegExp.escape(escaped) + boundary;
  const quoted = new RegExp(String.raw`(?<=")${encodedRoot}((?:\\\\|[^\\":])*)`, "gi");
  const unquoted = new RegExp(String.raw`${encodedRoot}((?:\\\\|[^\\"\s])*)`, "gi");
  const normalize = (_match: string, tail: string) => `.${tail.replaceAll("\\\\", "/")}`;
  const native = new RegExp(RegExp.escape(root) + boundary + String.raw`([\\/][^\s"']*)?`, "gi");
  return (text: string) =>
    text
      .replace(quoted, normalize)
      .replace(unquoted, normalize)
      .replace(
        native,
        (_match, tail: string | undefined) => `.${(tail ?? "").replaceAll("\\", "/")}`,
      )
      .replace(prefix, ".");
}
