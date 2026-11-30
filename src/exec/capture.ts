export interface CaptureOptions {
  readonly headBytes: number;
  readonly tailBytes: number;
  readonly maxBytes: number;
  readonly onLimit: () => void;
}

export interface Captured {
  readonly head: Uint8Array;
  readonly tail: Uint8Array;
  readonly totalBytes: number;
  readonly totalLines: number;
}

export interface Capture {
  readonly done: Promise<void>;
  cancel(): Promise<void>;
  result(): Captured;
}

class TailRing {
  private readonly buf: Uint8Array;
  private pos = 0;
  private bytesWritten = 0;
  constructor(capacity: number) {
    this.buf = new Uint8Array(capacity);
  }

  write(chunk: Uint8Array): void {
    const length = this.buf.length;
    const n = chunk.length;
    if (length === 0) return;

    if (n >= length) {
      this.buf.set(chunk.subarray(n - length), 0);
      this.pos = 0;
      this.bytesWritten += n;
      return;
    }

    const first = Math.min(n, length - this.pos);
    this.buf.set(chunk.subarray(0, first), this.pos);
    this.buf.set(chunk.subarray(first), 0);
    this.pos = (this.pos + n) % length;
    this.bytesWritten += n;
  }

  bytes(): Uint8Array {
    if (this.bytesWritten < this.buf.length) {
      return this.buf.slice(0, this.pos);
    }

    const out = new Uint8Array(this.buf.length);
    const olderLen = this.buf.length - this.pos;
    out.set(this.buf.subarray(this.pos), 0);
    out.set(this.buf.subarray(0, this.pos), olderLen);
    return out;
  }
}

const NEWLINE = 0x0a;

export function capture(
  streams: readonly ReadableStream<Uint8Array>[],
  options: CaptureOptions,
): Capture {
  const head = new Uint8Array(options.headBytes);
  let headLen = 0;
  const ring = new TailRing(options.tailBytes);
  let totalBytes = 0;
  let totalLines = 0;
  let hitLimit = false;

  function take(chunk: Uint8Array): void {
    totalBytes += chunk.length;
    for (let i = chunk.indexOf(NEWLINE); i !== -1; i = chunk.indexOf(NEWLINE, i + 1)) {
      totalLines++;
    }
    if (!hitLimit && totalBytes > options.maxBytes) {
      hitLimit = true;
      options.onLimit();
    }
    const room = head.length - headLen;
    const k = Math.min(room, chunk.length);

    head.set(chunk.subarray(0, k), headLen);
    headLen += k;

    ring.write(chunk.subarray(k));
  }

  const readers = streams.map((s) => s.getReader());
  async function streamer(reader: (typeof readers)[number]): Promise<void> {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        take(value);
      }
    } finally {
      reader.releaseLock();
    }
  }

  const tasks = readers.map(streamer);
  const done = Promise.all(tasks).then(() => {});

  async function cancel(): Promise<void> {
    await Promise.all(readers.map((r) => r.cancel().catch(() => {})));
  }
  function result(): Captured {
    const tailBytes = ring.bytes();

    if (totalBytes <= options.headBytes + options.tailBytes) {
      const merged = new Uint8Array(headLen + tailBytes.length);
      merged.set(head.subarray(0, headLen), 0);
      merged.set(tailBytes, headLen);
      return { head: merged, tail: new Uint8Array(0), totalBytes, totalLines };
    }

    return {
      head: head.slice(0, headLen),
      tail: tailBytes,
      totalBytes,
      totalLines,
    };
  }
  return { done, cancel, result };
}
