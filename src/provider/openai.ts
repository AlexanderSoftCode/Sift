import { StreamAssembler } from "./assembler";
import { APIError } from "./errors";
import { backoffDelay, errorFromResponse, MAX_RETRIES, MAX_SERVER_DELAY_MS } from "./retry";
import { readSSE } from "./sse";
import type { ModelRequest, Provider, ProviderEvent, Usage } from "./types";

export const DEFAULT_HEADERS_TIMEOUT_MS = 300_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 900_000;

export type FetchLike = (
  url: string,
  init: RequestInit & { timeout?: boolean },
) => Promise<Response>;

export interface TransportOptions {
  readonly getApiKey: (opts: { signal: AbortSignal; force: boolean }) => string | Promise<string>;
  readonly fetch?: FetchLike;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly random?: () => number;
  readonly now?: () => number;
  readonly monotonic?: () => number;
  readonly headersTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

export interface OpenAICompatOptions extends TransportOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly origin?: string;
  readonly effort?: string;
}

export function replayOrigin(opts: OpenAICompatOptions, url: string): string {
  return opts.origin ?? `${url}#${opts.model}`;
}

export interface SSEParser {
  readonly usage: Usage;
  readonly hasOutput: boolean;
  push(data: string): ProviderEvent[] | "stop";
  finish(): Extract<ProviderEvent, { type: "done" }>;
}

export interface StreamFormat {
  readonly origin: string;
  readonly url: string;
  readonly body: string;
  readonly createParser: () => SSEParser;
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function resolveTransport(opts: TransportOptions): Required<TransportOptions> {
  return {
    getApiKey: opts.getApiKey,
    fetch: opts.fetch ?? ((url, init) => fetch(url, init)),
    sleep: opts.sleep ?? abortableSleep,
    random: opts.random ?? Math.random,
    now: opts.now ?? Date.now,
    monotonic: opts.monotonic ?? (() => performance.now()),
    headersTimeoutMs: opts.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS,
    idleTimeoutMs: opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
  };
}

export async function* streamSSE(
  transport: Required<TransportOptions>,
  format: StreamFormat,
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  let apiKey = await getApiKey(transport, signal, false);
  let refreshed = false;
  for (let retry = 0, attemptNumber = 1; ; attemptNumber++) {
    let yielded = false;
    try {
      for await (const event of attempt(transport, format, apiKey, signal, attemptNumber)) {
        if (event.type === "text_delta" || event.type === "done") yielded = true;
        yield event;
      }
      return;
    } catch (caught) {
      const err = toAPIError(caught, signal);
      if (yielded) throw err;

      if (err.status === 401) {
        if (refreshed) throw err;
        refreshed = true;
        apiKey = await getApiKey(transport, signal, true);
        continue;
      }
      if (!err.retryable || retry >= MAX_RETRIES) throw err;

      if (err.retryAfterMs !== undefined && err.retryAfterMs > MAX_SERVER_DELAY_MS) {
        throw new APIError(
          err.kind,
          `${err.message} (the server asked to retry after ${seconds(err.retryAfterMs)}, longer than the ${seconds(MAX_SERVER_DELAY_MS)} limit)`,
          { status: err.status, retryAfterMs: err.retryAfterMs, code: err.code, cause: err },
        );
      }
      retry++;
      const delay = err.retryAfterMs ?? backoffDelay(retry, transport.random);
      try {
        await transport.sleep(delay, signal);
      } catch (sleepErr) {
        if (signal.aborted) throw cancelled(signal);
        throw sleepErr;
      }
    }
  }
}

export class OpenAICompatProvider implements Provider {
  private readonly url: string;
  private readonly transport: Required<TransportOptions>;

  constructor(private readonly opts: OpenAICompatOptions) {
    this.url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    this.transport = resolveTransport(opts);
  }

  async *stream(req: ModelRequest, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
    const origin = replayOrigin(this.opts, this.url);
    const needsReasoning =
      req.tools.length > 0 && new URL(this.url).hostname === "api.deepseek.com";
    const body = JSON.stringify({
      model: this.opts.model,
      messages: req.messages.map((m) => {
        if (m.role !== "assistant") return m;
        const { origin: source, responsesItems: _, ...rest } = m;
        if (source !== origin) delete rest.reasoning_content;
        if (needsReasoning) rest.reasoning_content ??= "";
        return rest;
      }),
      ...(req.tools.length > 0 ? { tools: req.tools } : {}),
      stream: true,
      stream_options: { include_usage: true },
      ...(this.opts.effort?.trim() ? { reasoning_effort: this.opts.effort } : {}),
    });
    yield* streamSSE(
      this.transport,
      { url: this.url, origin, body, createParser: createChatCompletionsParser },
      signal,
    );
  }
}

function createChatCompletionsParser(): SSEParser {
  const assembler = new StreamAssembler();
  return {
    get usage() {
      return assembler.usage;
    },
    get hasOutput() {
      return assembler.hasOutput;
    },
    push(data: string): ProviderEvent[] | "stop" {
      if (data === "[DONE]") return "stop";
      const delta = assembler.pushDelta(parseChunk(data));
      const events: ProviderEvent[] = [];
      if (delta.reasoning !== undefined) {
        events.push({ type: "reasoning_delta", text: delta.reasoning });
      }
      if (delta.text !== undefined) {
        events.push({ type: "text_delta", text: delta.text });
      }
      return events;
    },
    finish() {
      return { type: "done", ...assembler.finish() };
    },
  };
}

export async function getApiKey(
  transport: Required<TransportOptions>,
  signal: AbortSignal,
  force: boolean,
): Promise<string> {
  if (signal.aborted) throw cancelled(signal);
  const abort = untilAborted(signal);
  let key: string;
  try {
    key = await Promise.race([transport.getApiKey({ signal, force }), abort.promise]);
  } catch (err) {
    if (err instanceof APIError) throw err;
    if (signal.aborted) throw cancelled(signal);
    throw new APIError("auth", `could not get the API key: ${errorMessage(err)}`, { cause: err });
  } finally {
    abort.cleanup();
  }
  if (signal.aborted) throw cancelled(signal);
  return key;
}

async function* attempt(
  transport: Required<TransportOptions>,
  format: StreamFormat,
  apiKey: string,
  signal: AbortSignal,
  attemptNumber: number,
): AsyncGenerator<ProviderEvent> {
  if (signal.aborted) throw cancelled(signal);
  const parser = format.createParser();
  let firstOutputMs: number | undefined;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number, message: string) => {
    clearTimeout(timer);
    timer = setTimeout(() => ctrl.abort(new APIError("timeout", message)), ms);
  };
  const armIdle = () =>
    arm(
      transport.idleTimeoutMs,
      `the model stream was idle for ${seconds(transport.idleTimeoutMs)}`,
    );

  let outcome: ReturnType<SSEParser["finish"]> | APIError;
  const start = transport.monotonic();
  try {
    arm(
      transport.headersTimeoutMs,
      `no response headers within ${seconds(transport.headersTimeoutMs)}`,
    );
    const res = await transport.fetch(format.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: format.body,
      signal: ctrl.signal,
      timeout: false,
    });
    if (!res.ok) {
      const text = await res.text();
      throw errorFromResponse(res.status, res.statusText, res.headers, text, transport.now());
    }
    if (!res.body) {
      throw new APIError(
        "network",
        "the provider returned a successful response without a response body",
        { code: "stream_truncated" },
      );
    }

    armIdle();
    for await (const data of readSSE(res.body, armIdle)) {
      if (signal.aborted) throw cancelled(signal);
      const events = parser.push(data);
      if (firstOutputMs === undefined && parser.hasOutput)
        firstOutputMs = transport.monotonic() - start;
      if (events === "stop") break;
      for (const event of events) {
        clearTimeout(timer);
        yield event;
        if (signal.aborted) throw cancelled(signal);
        armIdle();
      }
    }
    if (signal.aborted) throw cancelled(signal);
    outcome = parser.finish();
  } catch (caught) {
    outcome = toAPIError(caught, signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }

  const timing = {
    type: "attempt_end" as const,
    attempt: attemptNumber,
    durationMs: transport.monotonic() - start,
    ...(firstOutputMs === undefined ? {} : { firstOutputMs }),
  };
  if (outcome instanceof APIError) {
    const usage = parser.usage;
    yield {
      ...timing,
      error: outcome,
      ...(usage.unknownCalls ? {} : { usage: { ...usage, calls: 0 } }),
    };
    throw outcome;
  }
  yield { ...outcome, message: { ...outcome.message, origin: format.origin } };
  yield timing;
}

function cancelled(signal: AbortSignal): APIError {
  return new APIError("cancelled", "request cancelled", { cause: signal.reason });
}

function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10} s`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseChunk(data: string): unknown {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch (err) {
    throw new APIError("server", "invalid model stream: a chunk was not valid JSON", {
      code: "invalid_stream",
      cause: err,
    });
  }
  return json;
}

function toAPIError(caught: unknown, signal: AbortSignal): APIError {
  if (caught instanceof APIError) return caught;
  if (signal.aborted) return cancelled(signal);
  if (caught instanceof Error && caught.name === "TimeoutError") {
    return new APIError("timeout", caught.message, { cause: caught });
  }
  return new APIError("network", `network error: ${errorMessage(caught)}`, { cause: caught });
}

function untilAborted(signal: AbortSignal): { promise: Promise<never>; cleanup: () => void } {
  let onAbort: (() => void) | undefined;
  const promise = new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(cancelled(signal));
      return;
    }
    onAbort = () => reject(cancelled(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return {
    promise,
    cleanup: () => {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    },
  };
}
