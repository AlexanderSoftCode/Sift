import { describe, expect, test } from "bun:test";
import { readSSE } from "./sse";

const enc = new TextEncoder();

function streamOf(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk);
      c.close();
    },
  });
}

function bytewise(text: string): Uint8Array[] {
  return [...enc.encode(text)].map((b) => Uint8Array.of(b));
}

async function collect(
  chunks: readonly Uint8Array[],
): Promise<{ events: string[]; activity: number }> {
  let activity = 0;
  const events: string[] = [];
  for await (const e of readSSE(streamOf(chunks), () => activity++)) events.push(e);
  return { events, activity };
}

async function both(text: string): Promise<string[]> {
  const whole = await collect([enc.encode(text)]);
  const split = await collect(bytewise(text));
  expect(split.events).toEqual(whole.events);
  return whole.events;
}

describe("readSSE framing", () => {
  test("yields the data of each event", async () => {
    expect(await both('data: {"a":1}\n\ndata: {"b":2}\n\n')).toEqual(['{"a":1}', '{"b":2}']);
  });

  test("strips exactly one leading space after the colon", async () => {
    expect(await both("data:x\n\ndata:  y\n\n")).toEqual(["x", " y"]);
  });

  test("joins multi-line data with newlines", async () => {
    expect(await both("data: one\ndata: two\n\n")).toEqual(["one\ntwo"]);
  });

  test("accepts CRLF and bare CR line endings", async () => {
    expect(await both("data: a\r\n\r\ndata: b\r\rdata: c\n\n")).toEqual(["a", "b", "c"]);
  });

  test("ignores comment lines and other fields", async () => {
    expect(
      await both(": OPENROUTER PROCESSING\n\nevent: message\nid: 7\nretry: 10\ndata: x\n\n"),
    ).toEqual(["x"]);
  });

  test("never yields an empty event", async () => {
    expect(await both("data:\n\n\n\ndata: \n\n: ping\n\n")).toEqual([]);
  });

  test("a data line with no colon counts as empty data", async () => {
    expect(await both("data\ndata: x\n\n")).toEqual(["\nx"]);
  });

  test("passes [DONE] through as data", async () => {
    expect(await both("data: [DONE]\n\n")).toEqual(["[DONE]"]);
  });
});

describe("readSSE end of stream", () => {
  test("dispatches a pending event with no trailing newline", async () => {
    expect(await both('data: {"foo":"bar"}')).toEqual(['{"foo":"bar"}']);
  });

  test("dispatches a pending event with one trailing newline", async () => {
    expect(await both('data: {"first":1}\n\ndata: {"second":2}\n')).toEqual([
      '{"first":1}',
      '{"second":2}',
    ]);
  });

  test("an empty body yields nothing", async () => {
    expect((await collect([])).events).toEqual([]);
  });
});

describe("readSSE decoding", () => {
  test("decodes multi-byte characters split across chunks", async () => {
    expect(await both("data: 修€😀\n\n")).toEqual(["修€😀"]);
  });

  test("strips a leading UTF-8 BOM", async () => {
    expect(await both("\uFEFFdata: x\n\n")).toEqual(["x"]);
  });

  test("keeps a BOM that is not at the start", async () => {
    expect(await both("data: a\uFEFFb\n\n")).toEqual(["a\uFEFFb"]);
  });
});

describe("readSSE chunk boundaries", () => {
  test("dispatches on CR before the LF of a split CRLF arrives", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        c.enqueue(enc.encode("data: a\r"));
        c.enqueue(enc.encode("\n\r"));
        await gate;
        c.enqueue(enc.encode("\ndata: b\r\n\r\n"));
        c.close();
      },
    });
    const it = readSSE(body, () => {})[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe("a");
    release();
    expect((await it.next()).value).toBe("b");
    expect((await it.next()).done).toBe(true);
  });

  test("an LF after a CR at a chunk end is not an extra blank line", async () => {
    const { events } = await collect([enc.encode("data: a\r"), enc.encode("\ndata: b\n\n")]);
    expect(events).toEqual(["a\nb"]);
  });
});

describe("readSSE activity and cleanup", () => {
  test("reports activity for every chunk, including comment-only chunks", async () => {
    const { events, activity } = await collect([
      enc.encode(": keepalive\n\n"),
      enc.encode(": keepalive\n\n"),
      enc.encode("data: x\n\n"),
    ]);
    expect(events).toEqual(["x"]);
    expect(activity).toBe(3);
  });

  test("an early break cancels the body", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(enc.encode("data: x\n\n"));
      },
      cancel() {
        cancelled = true;
      },
    });
    for await (const _ of readSSE(body, () => {})) break;
    expect(cancelled).toBe(true);
    expect(body.locked).toBe(false);
  });

  test("a read error propagates and releases the body", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulls++ === 0) c.enqueue(enc.encode("data: x\n\n"));
        else c.error(new Error("connection reset"));
      },
    });
    const events: string[] = [];
    await expect(
      (async () => {
        for await (const e of readSSE(body, () => {})) events.push(e);
      })(),
    ).rejects.toThrow("connection reset");
    expect(events).toEqual(["x"]);
    expect(body.locked).toBe(false);
  });
});
