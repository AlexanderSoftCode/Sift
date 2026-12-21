import { describe, expect, test } from "bun:test";
import type { AgentEvent, AgentEventBody } from "../agent/events";
import type { AssistantMessage } from "../provider/types";
import { UNKNOWN_USAGE } from "../provider/types";
import { keyArg, Output, type OutputStream, Renderer } from "./output";
import { MemoryStream } from "./test_streams";

function errno(code: string): Error {
  return Object.assign(new Error(`write ${code}`), { code });
}

function event(body: AgentEventBody): AgentEvent {
  return { ...body, agentId: "0" };
}

function messageEnd(message: AssistantMessage): AgentEvent {
  return event({
    type: "message_end",
    message,
    finishReason: message.tool_calls ? "tool_calls" : "stop",
    usage: UNKNOWN_USAGE,
  });
}

const CALL = { id: "c1", type: "function" as const, function: { name: "bash", arguments: "{}" } };

describe("Output", () => {
  test("attaches error listeners to both streams", () => {
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    new Output(stdout, stderr);
    expect(stdout.errorListeners.length).toBe(1);
    expect(stderr.errorListeners.length).toBe(1);
  });

  test("info writes a line to stderr and redacts secrets", () => {
    const stderr = new MemoryStream();
    const out = new Output(new MemoryStream(), stderr);
    out.redact("sk-secret");
    out.redact("");
    out.redact("k");
    out.info("bad key sk-secret, again sk-secret");
    expect(stderr.text).toBe("bad key [redacted], again [redacted]\n");
  });

  test("secrets shorter than 8 characters are not redacted, so words stay intact", () => {
    const stderr = new MemoryStream();
    const out = new Output(new MemoryStream(), stderr);
    out.redact("work");
    out.redact("12345678");
    out.info("network error 12345678");
    expect(stderr.text).toBe("network error [redacted]\n");
  });

  test("info swallows a throwing stderr", () => {
    const stderr: OutputStream = {
      write() {
        throw errno("EBADF");
      },
      on: () => undefined,
    };
    const out = new Output(new MemoryStream(), stderr);
    expect(() => out.info("x")).not.toThrow();
  });

  test("reply adds a missing final newline and redacts", async () => {
    const stdout = new MemoryStream();
    const out = new Output(stdout, new MemoryStream());
    out.redact("my-secret");
    expect(await out.reply("the my-secret is out")).toBeUndefined();
    expect(await out.reply("two\n")).toBeUndefined();
    expect(stdout.text).toBe("the [redacted] is out\ntwo\n");
  });

  test("EPIPE on stdout is not an error", async () => {
    const out = new Output(new MemoryStream(() => errno("EPIPE")), new MemoryStream());
    expect(await out.reply("x")).toBeUndefined();
  });

  test("other stdout errors are returned, async or thrown", async () => {
    const out = new Output(new MemoryStream(() => errno("ENOSPC")), new MemoryStream());
    expect(((await out.reply("x")) as NodeJS.ErrnoException).code).toBe("ENOSPC");

    const throwing: OutputStream = {
      write() {
        throw errno("EBADF");
      },
      on: () => undefined,
    };
    const out2 = new Output(throwing, new MemoryStream());
    expect(((await out2.reply("x")) as NodeJS.ErrnoException).code).toBe("EBADF");
  });
});

describe("Renderer", () => {
  function setup() {
    const stderr = new MemoryStream();
    const renderer = new Renderer(new Output(new MemoryStream(), stderr));
    return { stderr, renderer };
  }

  test("text from a turn with tool calls goes to stderr; the final turn becomes the reply", () => {
    const { stderr, renderer } = setup();
    renderer.emit(messageEnd({ role: "assistant", content: "Let me look.\n", tool_calls: [CALL] }));
    renderer.emit(
      event({ type: "tool_start", callId: "c1", name: "bash", args: '{"command":"ls"}' }),
    );
    renderer.emit(event({ type: "tool_end", callId: "c1", content: "a\n[exit code 0]" }));
    renderer.emit(messageEnd({ role: "assistant", content: "Done." }));
    expect(stderr.text).toBe("Let me look.\n· bash: ls\n");
    expect(renderer.reply).toBe("Done.");
  });

  test("text deltas are not printed as they stream", () => {
    const { stderr, renderer } = setup();
    renderer.emit(event({ type: "text_delta", text: "partial" }));
    expect(stderr.text).toBe("");
    expect(renderer.reply).toBeUndefined();
  });

  test("a tool turn with no text prints only the tool lines", () => {
    const { stderr, renderer } = setup();
    renderer.emit(messageEnd({ role: "assistant", content: null, tool_calls: [CALL] }));
    renderer.emit(messageEnd({ role: "assistant", content: "  ", tool_calls: [CALL] }));
    expect(stderr.text).toBe("");
  });

  test("a failed call adds an indented first line of its error", () => {
    const { stderr, renderer } = setup();
    renderer.emit(
      event({
        type: "tool_end",
        callId: "c1",
        content: "error: edit_file: old_string not found in a.ts; read it again\nclosest: line 3",
        error: "tool_error",
      }),
    );
    expect(stderr.text).toBe("  error: edit_file: old_string not found in a.ts; read it again\n");
  });

  test("a cancelled call's marker is shown as is", () => {
    const { stderr, renderer } = setup();
    renderer.emit(
      event({ type: "tool_end", callId: "c1", content: "[cancelled: not run]", error: "not_run" }),
    );
    expect(stderr.text).toBe("  error: [cancelled: not run]\n");
  });

  test("a later tool turn clears an earlier reply", () => {
    const { renderer } = setup();
    renderer.emit(messageEnd({ role: "assistant", content: "first" }));
    renderer.emit(messageEnd({ role: "assistant", content: "more", tool_calls: [CALL] }));
    expect(renderer.reply).toBeUndefined();
  });
});

describe("keyArg", () => {
  test.each([
    ["bash", { command: "bun test src/parser" }, "bun test src/parser"],
    ["read_file", { path: "src/a.ts", offset: 10 }, "src/a.ts"],
    ["edit_file", { path: "src/a.ts", old_string: "x" }, "src/a.ts"],
    ["write_file", { path: "b.ts", content: "y" }, "b.ts"],
    ["glob", { pattern: "**/*.ts" }, "**/*.ts"],
    ["grep", { pattern: "parseHeader", path: "src" }, "parseHeader"],
  ])("%s shows its key argument", (tool, args, shown) => {
    expect(keyArg(tool, JSON.stringify(args))).toBe(shown);
  });

  test("a multi-line value shows its first line and an ellipsis", () => {
    expect(keyArg("bash", JSON.stringify({ command: "cd x &&\nbun test" }))).toBe("cd x && …");
  });

  test("a long value is cut to 120 characters", () => {
    const shown = keyArg("bash", JSON.stringify({ command: "a".repeat(300) }));
    expect(shown).toBe(`${"a".repeat(119)}…`);
  });

  test("unknown tools, bad JSON and missing keys show nothing", () => {
    expect(keyArg("nope", '{"path":"a"}')).toBeUndefined();
    expect(keyArg("bash", "{not json")).toBeUndefined();
    expect(keyArg("bash", "null")).toBeUndefined();
    expect(keyArg("bash", '{"cmd":"ls"}')).toBeUndefined();
  });

  test("a tool with no key argument is shown by name only", () => {
    const stderr = new MemoryStream();
    const renderer = new Renderer(new Output(new MemoryStream(), stderr));
    renderer.emit(event({ type: "tool_start", callId: "c1", name: "bash", args: "{" }));
    expect(stderr.text).toBe("· bash\n");
  });
});

test("log redaction covers literal and JSON-escaped secrets registered during a run", () => {
  const out = new Output(new MemoryStream(), new MemoryStream());
  const secret = 'token-"with\\escapes';
  const args = JSON.stringify({ command: secret });
  expect(out.scrubLog(args)).toBe(args);
  out.redact(secret);
  expect(out.scrubLog(args)).toBe('{"command":"[redacted]"}');
  expect(out.scrubLog(secret)).toBe("[redacted]");
});

test("log redaction matches the longest secret across literal and escaped forms", () => {
  const out = new Output(new MemoryStream(), new MemoryStream());
  const shorter = 'aaaa"bbbb';
  const longer = 'prefix_aaaa\\"bbbb';
  out.redact(shorter);
  out.redact(longer);
  expect(out.scrubLog(longer)).toBe("[redacted]");
  expect(out.scrubLog(JSON.stringify({ shorter, longer }))).toBe(
    '{"shorter":"[redacted]","longer":"[redacted]"}',
  );
});

test("log redaction matches a secret whose characters use any JSON escape", () => {
  const out = new Output(new MemoryStream(), new MemoryStream());
  const secret = "sk-te/st0123456789";
  out.redact(secret);
  const unicode = [...secret].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  for (const form of [
    String.raw`sk-\u0074e/st0123456789`,
    String.raw`s\u006B-te/st0123456789`,
    String.raw`sk-te\/st0123456789`,
    unicode.join(""),
  ]) {
    expect(out.scrubLog(`{"auth":"${form}"}`)).toBe('{"auth":"[redacted]"}');
  }
});

test("a redacted secret ending in a backslash leaves the JSON around it valid", () => {
  const out = new Output(new MemoryStream(), new MemoryStream());
  out.redact("token-ends-with\\");
  const args = JSON.stringify({ k: "token-ends-with\\", next: "x" });
  expect(JSON.parse(out.scrubLog(args))).toEqual({ k: "[redacted]", next: "x" });
});

test("a secret JSON must escape matches only its exact forms, without backtracking", () => {
  const out = new Output(new MemoryStream(), new MemoryStream());
  const backslashes = `${"\\".repeat(32)}x`;
  const control = `${"\u0001".repeat(20)}x`;
  out.redact(backslashes);
  out.redact(control);
  const nearMisses = `${"\\".repeat(48)}y ${"\\u0001".repeat(30)}y`;
  expect(out.scrubLog(nearMisses)).toBe(nearMisses);
  expect(out.scrubLog(JSON.stringify({ a: backslashes, b: control }))).toBe(
    '{"a":"[redacted]","b":"[redacted]"}',
  );
});
