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
  function scrub(text: string, wholePath = false) {
    return relative(opts.scrub(text), wholePath);
  }

  function append(record: LogRecord) {
    const json = JSON.stringify(record, (key, value: unknown) => {
      if (typeof value === "string") {
        return key === "args" || key === "arguments" ? scrubArguments(value, scrub) : scrub(value);
      }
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

// Re-encoding a whole arguments object would round large integers, discard
// duplicate keys and change whitespace. Only replace affected string tokens.
function scrubArguments(source: string, scrub: (text: string, wholePath?: boolean) => string) {
  let pathValue = false;
  let end = 0;
  let result = "";
  // Leave a partial escape outside the token if the stream ended mid-string.
  const strings = /"(?:\\u[\da-fA-F]{4}|\\[^u]|[^"\\])*(")?/g;
  for (const token of source.matchAll(strings)) {
    const complete = token[1] !== undefined;
    const gap = source.slice(end, token.index);
    result += scrub(gap);
    end = token.index + token[0].length;
    let decoded: string;
    try {
      decoded = JSON.parse(complete ? token[0] : `${token[0]}"`);
    } catch {
      result += scrub(token[0]);
      pathValue = false;
      continue;
    }
    const clean = scrub(decoded, pathValue && gap.trim() === ":");
    if (clean === decoded) result += token[0];
    else {
      const encoded = JSON.stringify(clean);
      result += complete ? encoded : encoded.slice(0, -1);
    }
    pathValue = decoded === "path";
  }
  return result + scrub(source.slice(end));
}

function workspaceScrubber(root: string) {
  const windows = path.win32.isAbsolute(root) && !path.posix.isAbsolute(root);
  const paths = windows ? path.win32 : path.posix;
  if (root === paths.parse(root).root)
    return (text: string) => text.replaceAll(`Workspace: ${root}\n`, "Workspace: .\n");
  const pattern = windows
    ? root
        .split("\\")
        .map((part) => RegExp.escape(part))
        .join("[\\\\/]")
    : RegExp.escape(root);
  const before = String.raw`(?<![^\s"'\x60()\[\]{}<>,;:=])`;
  const after = String.raw`(?=$|[\\/\s"'\x60()\[\]{}<>,;:!?#]|\.(?![\w.-]))`;
  const prefix = new RegExp(before + pattern + after, windows ? "gi" : "g");
  return (text: string, wholePath = false) => {
    if (!windows) return text.replace(prefix, ".");
    let result = "";
    let end = 0;
    for (const match of text.matchAll(prefix)) {
      if (match.index < end) continue;
      result += `${text.slice(end, match.index)}.`;
      end = match.index + match[0].length;
      if (text[end] !== "\\" && text[end] !== "/") continue;
      const quote = text[match.index - 1];
      const closing = quote === '"' || quote === "'" ? text.indexOf(quote, end) : -1;
      // Only a path field or an explicitly quoted path can contain spaces.
      const tail =
        wholePath && match.index === 0
          ? text.length
          : closing !== -1
            ? closing
            : end + (text.slice(end).match(/^[^\s"',;()[\]{}<>|]+/)?.[0].length ?? 0);
      result += text.slice(end, tail).replaceAll("\\", "/");
      end = tail;
    }
    return result + text.slice(end);
  };
}
