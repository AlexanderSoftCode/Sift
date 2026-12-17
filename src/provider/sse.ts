export async function* readSSE(
  body: ReadableStream<Uint8Array>,
  onActivity: () => void,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();

  let line = "";
  let dataLines: string[] = [];
  let skipNextLF = false;

  function endLine(): string | undefined {
    const current = line;
    line = "";

    if (current === "") {
      if (dataLines.length === 0) return undefined;
      const payload = dataLines.join("\n");
      dataLines = [];
      return payload === "" ? undefined : payload;
    }

    if (current.startsWith(":")) return undefined;

    const colon = current.indexOf(":");
    const field = colon === -1 ? current : current.slice(0, colon);
    if (field !== "data") return undefined;

    let value = colon === -1 ? "" : current.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    dataLines.push(value);
    return undefined;
  }

  function* feed(text: string): Generator<string> {
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (skipNextLF) {
        skipNextLF = false;
        if (ch === "\n") {
          start = i + 1;
          continue;
        }
      }
      if (ch !== "\n" && ch !== "\r") continue;

      line += text.slice(start, i);
      start = i + 1;
      skipNextLF = ch === "\r";
      const event = endLine();
      if (event !== undefined) yield event;
    }
    line += text.slice(start);
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      onActivity();
      yield* feed(decoder.decode(value, { stream: true }));
    }

    yield* feed(decoder.decode());
    if (line !== "") endLine();
    const last = endLine();
    if (last !== undefined) yield last;
  } finally {
    // Cleanup must preserve the original stream error.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
