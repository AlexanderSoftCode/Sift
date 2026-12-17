import { describe, expect, test } from "bun:test";
import { capture } from "./capture";

const ENC = new TextEncoder();
const DEC = new TextDecoder();

function controlled() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    stream,
    push: (text: string) => controller.enqueue(ENC.encode(text)),
    close: () => controller.close(),
  };
}

function fromChunks(...chunks: string[]) {
  const s = controlled();
  for (const chunk of chunks) s.push(chunk);
  s.close();
  return s.stream;
}

const opts = { headBytes: 4, tailBytes: 6, maxBytes: 1000, onLimit: () => {} };

async function run(chunks: string[], options = opts) {
  const c = capture([fromChunks(...chunks)], options);
  await c.done;
  const r = c.result();
  return { head: DEC.decode(r.head), tail: DEC.decode(r.tail), total: r.totalBytes };
}

describe("capture head and tail", () => {
  test("empty output", async () => {
    expect(await run([])).toEqual({ head: "", tail: "", total: 0 });
  });

  test("output shorter than the head stays in head", async () => {
    expect(await run(["ab"])).toEqual({ head: "ab", tail: "", total: 2 });
  });

  test("output between head and head + tail is all in head, tail empty", async () => {
    expect(await run(["abcdefg"])).toEqual({ head: "abcdefg", tail: "", total: 7 });
  });

  test("output of exactly head + tail is not split", async () => {
    expect(await run(["abcd", "efghij"])).toEqual({ head: "abcdefghij", tail: "", total: 10 });
  });

  test("one byte over head + tail splits into head and tail", async () => {
    expect(await run(["abcdefghijk"])).toEqual({ head: "abcd", tail: "fghijk", total: 11 });
  });

  test("a chunk straddling the head boundary goes partly to the tail", async () => {
    expect(await run(["abc", "defghijklmnop"])).toEqual({
      head: "abcd",
      tail: "klmnop",
      total: 16,
    });
  });

  test("many small chunks wrap the tail ring in order", async () => {
    const chunks = "abcdefghijklmnopqrstuvwxyz".split("");
    expect(await run(chunks)).toEqual({ head: "abcd", tail: "uvwxyz", total: 26 });
  });

  test("uneven chunks wrapping the ring keep the last bytes in order", async () => {
    expect(await run(["abcd", "efg", "hijk", "lm", "nopqr", "s"])).toEqual({
      head: "abcd",
      tail: "nopqrs",
      total: 19,
    });
  });

  test("a chunk larger than the tail replaces the whole ring", async () => {
    expect(await run(["abcd", "xy", "0123456789"])).toEqual({
      head: "abcd",
      tail: "456789",
      total: 16,
    });
  });

  test("tailBytes of 0 keeps only the head", async () => {
    expect(await run(["abcdefgh"], { ...opts, tailBytes: 0 })).toEqual({
      head: "abcd",
      tail: "",
      total: 8,
    });
  });
});

describe("capture line count", () => {
  test("counts every newline, including dropped ones and those split across chunks", async () => {
    const c = capture([fromChunks("a\nb", "\n\n", "cccccccccc\nd")], opts);
    await c.done;
    expect(c.result().totalLines).toBe(4);
  });

  test("a final line without a newline is not counted", async () => {
    const c = capture([fromChunks("ab")], opts);
    await c.done;
    expect(c.result().totalLines).toBe(0);
  });
});

describe("capture streams", () => {
  test("two streams are combined in arrival order", async () => {
    const out = controlled();
    const err = controlled();
    const c = capture([out.stream, err.stream], { ...opts, headBytes: 100 });
    out.push("a");
    await Bun.sleep(1);
    err.push("b");
    await Bun.sleep(1);
    out.push("c");
    await Bun.sleep(1);
    out.close();
    err.close();
    await c.done;
    expect(DEC.decode(c.result().head)).toBe("abc");
  });

  test("done waits for every stream to end", async () => {
    const a = controlled();
    const b = controlled();
    const c = capture([a.stream, b.stream], opts);
    let settled = false;
    const observed = c.done.then(() => {
      settled = true;
    });
    a.close();
    await Bun.sleep(5);
    expect(settled).toBe(false);
    b.close();
    await observed;
    expect(settled).toBe(true);
  });

  test("cancel ends done while a stream is still open", async () => {
    const open = controlled();
    const c = capture([open.stream], opts);
    open.push("hi");
    await Bun.sleep(1);
    await c.cancel();
    await c.done;
    expect(DEC.decode(c.result().head)).toBe("hi");
  });

  test("onLimit fires once when the total passes maxBytes, and counting continues", async () => {
    let calls = 0;
    const r = await run(["12345", "6", "789", "0"], {
      ...opts,
      maxBytes: 5,
      onLimit: () => {
        calls++;
      },
    });
    expect(calls).toBe(1);
    expect(r.total).toBe(10);
  });

  test("onLimit does not fire at exactly maxBytes", async () => {
    let calls = 0;
    await run(["12345"], {
      ...opts,
      maxBytes: 5,
      onLimit: () => {
        calls++;
      },
    });
    expect(calls).toBe(0);
  });
});
