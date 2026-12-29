import { APIError } from "./errors";
import type { FetchLike } from "./openai";
import type { ModelRequest, ProviderEvent } from "./types";

const enc = new TextEncoder();

export type Part = string | { wait: number };

interface Call {
  readonly url: string;
  readonly init: RequestInit & { timeout?: boolean };
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
  readonly signal: AbortSignal;
}

export type Reply = (call: Call) => Response | Promise<Response>;

export function never(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export const tracked = new WeakMap<Response, { cancelled: boolean }>();

export function stream(signal: AbortSignal, parts: readonly Part[], init?: ResponseInit): Response {
  const queue = [...parts];
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      signal.addEventListener(
        "abort",
        () => {
          try {
            c.error(signal.reason);
          } catch {
            // The body may already be closed or cancelled.
          }
        },
        { once: true },
      );
    },
    async pull(c) {
      for (;;) {
        const part = queue.shift();
        if (part === undefined) {
          c.close();
          return;
        }
        if (part === "STALL") {
          await never(signal).catch(() => undefined);
          return;
        }
        if (part === "DROP") {
          c.error(new TypeError("socket connection was closed unexpectedly"));
          return;
        }
        if (typeof part === "object") {
          await Bun.sleep(part.wait);
          continue;
        }
        c.enqueue(enc.encode(part));
        return;
      }
    },
    cancel() {
      state.cancelled = true;
    },
  });
  const res = new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    ...init,
  });
  tracked.set(res, state);
  return res;
}

export function sse(parts: readonly Part[], init?: ResponseInit): Reply {
  return (call) => stream(call.signal, parts, init);
}

export function error(status: number, body = "", headers: Record<string, string> = {}): Reply {
  return () => new Response(body, { status, headers });
}

/** Answers each request with the next reply, and records what was sent. */
export function fakeFetch(replies: readonly Reply[]): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call: Call = {
      url,
      init,
      body: JSON.parse(init.body as string) as Record<string, unknown>,
      headers: new Headers(init.headers),
      signal: init.signal as AbortSignal,
    };
    calls.push(call);
    const reply = replies[calls.length - 1];
    if (!reply) throw new Error(`no reply for request ${calls.length}`);
    return reply(call);
  };
  return { fetch, calls };
}

export async function fixture(name: string): Promise<string> {
  return Bun.file(new URL(`./fixtures/${name}.sse`, import.meta.url)).text();
}

export function pieces(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

export const REQ: ModelRequest = {
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ],
  tools: [],
};

export async function run(
  provider: { stream(req: ModelRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> },
  req: ModelRequest = REQ,
  signal: AbortSignal = new AbortController().signal,
): Promise<{ events: ProviderEvent[]; error?: APIError }> {
  const events: ProviderEvent[] = [];
  try {
    for await (const e of provider.stream(req, signal)) events.push(e);
    return { events };
  } catch (err) {
    if (!(err instanceof APIError)) throw err;
    return { events, error: err };
  }
}

export function texts(events: readonly ProviderEvent[]): string[] {
  return events.flatMap((e) => (e.type === "text_delta" ? [e.text] : []));
}

export function final(events: readonly ProviderEvent[]) {
  const last = events.at(-2);
  if (last?.type !== "done") throw new Error("no done event");
  const end = events.at(-1);
  if (end?.type !== "attempt_end") throw new Error("no attempt_end");
  return { ...last, usage: end.usage };
}
