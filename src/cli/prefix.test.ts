import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { LocalExecutor } from "../exec/local";
import { fakeFetch, sse } from "../provider/fake_fetch";
import { OpenAICompatProvider, type TransportOptions } from "../provider/openai";
import { ResponsesProvider } from "../provider/responses";
import { toolCall } from "../provider/scripted";
import type { Provider, ToolCall } from "../provider/types";
import { tempDirs } from "../test_dir";
import { createTools } from "../tools/index";
import { createRegistry } from "../tools/registry";
import { resolveRipgrep } from "../tools/ripgrep";
import { Workspace } from "../tools/workspace";
import { runCli } from "./run";
import { Session } from "./session";
import { FakeSignals } from "./test_signals";
import { MemoryStream } from "./test_streams";

const tempDir = tempDirs("sift-prefix-");

type Body = Record<string, unknown>;

interface Turn {
  readonly reasoning?: string;
  readonly text?: string;
  readonly call?: ToolCall;
}

/** The cached parts of one request, each item as the JSON that was sent. */
interface Sent {
  readonly system: string;
  readonly tools: readonly string[];
  readonly messages: readonly string[];
}

interface Format {
  readonly name: string;
  readonly create: (transport: TransportOptions) => Provider;
  readonly reply: (turn: Turn) => string[];
  readonly extract: (body: Body) => Sent;
  /** Found in the history only if the provider replayed or filled in reasoning. */
  readonly replayed: string;
}

const REASONING = "opaque-reasoning";
const TURNS: readonly Turn[] = [
  { reasoning: REASONING, call: toolCall("c1", "read_file", { path: "a.txt" }) },
  {
    text: "Now the edit.",
    call: toolCall("c2", "edit_file", { path: "a.txt", old_string: "old", new_string: "new" }),
  },
  { text: "Edited." },
  { text: "You're welcome." },
];

function data(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function strings(items: unknown): string[] {
  return ((items ?? []) as unknown[]).map((item) => JSON.stringify(item));
}

function chatReply({ reasoning, text, call }: Turn): string[] {
  const delta = {
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(text ? { content: text } : {}),
    ...(call ? { tool_calls: [{ index: 0, ...call }] } : {}),
  };
  return [
    data({ choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] }),
    "data: [DONE]\n\n",
  ];
}

function chatExtract(body: Body): Sent {
  const [first, ...rest] = body.messages as { role: string }[];
  return {
    system: first?.role === "system" ? JSON.stringify(first) : "",
    tools: strings(body.tools),
    messages: strings(rest),
  };
}

function responsesReply({ reasoning, text, call }: Turn): string[] {
  const items = [
    ...(reasoning
      ? [{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: reasoning }]
      : []),
    ...(text
      ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }]
      : []),
    ...(call
      ? [{ type: "function_call", id: `fc_${call.id}`, call_id: call.id, ...call.function }]
      : []),
  ];
  return [
    ...(text ? [data({ type: "response.output_text.delta", delta: text })] : []),
    ...items.map((item, i) => data({ type: "response.output_item.done", output_index: i, item })),
    data({ type: "response.completed", response: {} }),
  ];
}

const CHAT: Format = {
  name: "Chat Completions",
  create: (transport) =>
    new OpenAICompatProvider({ ...transport, baseUrl: "https://api.test/v1", model: "m" }),
  reply: chatReply,
  extract: chatExtract,
  replayed: `"reasoning_content":"${REASONING}"`,
};

const FORMATS: readonly Format[] = [
  CHAT,
  {
    ...CHAT,
    name: "DeepSeek",
    create: (transport) =>
      new OpenAICompatProvider({ ...transport, baseUrl: "https://api.deepseek.com", model: "m" }),
    replayed: '"reasoning_content":""',
  },
  {
    name: "Responses",
    create: (transport) =>
      new ResponsesProvider({ ...transport, baseUrl: "https://api.test/v1", model: "m" }),
    reply: responsesReply,
    extract: (body) => ({
      system: (body.instructions ?? "") as string,
      tools: strings(body.tools),
      messages: strings(body.input),
    }),
    replayed: `"encrypted_content":"${REASONING}"`,
  },
];

/** `alter` changes a request after the provider has serialized it. `n` counts from 1. */
type Alter = (body: Body, n: number) => void;

function connect(format: Format, turns: readonly Turn[], alter?: Alter) {
  const { fetch, calls } = fakeFetch(turns.map((turn) => sse(format.reply(turn))));
  const provider = format.create({
    getApiKey: () => "test-key",
    sleep: async () => {},
    fetch: (url, init) => {
      const body = JSON.parse(init.body as string) as Body;
      alter?.(body, calls.length + 1);
      return fetch(url, { ...init, body: JSON.stringify(body) });
    },
  });
  return {
    provider,
    sent: () => {
      expect(calls).toHaveLength(turns.length);
      const requests = calls.map((call) => format.extract(call.body));
      for (const { system, tools } of requests) {
        expect(system).not.toBeEmpty();
        expect(tools).not.toBeEmpty();
      }
      return requests;
    },
  };
}

function firstChange(
  where: string,
  before: readonly string[],
  after: readonly string[],
  length = before.length,
): string | undefined {
  for (let i = 0; i < length; i++) {
    if (before[i] !== after[i]) {
      return `${where} ${i + 1} changed\n- ${before[i] ?? "(none)"}\n+ ${after[i] ?? "(none)"}`;
    }
  }
}

function fixedPartChange(format: Format, requests: readonly Sent[]): string | undefined {
  const [first, ...rest] = requests as [Sent, ...Sent[]];
  for (const [i, next] of rest.entries()) {
    const where = `${format.name}, request ${i + 2}:`;
    const change =
      firstChange(`${where} system prompt`, [first.system], [next.system]) ??
      firstChange(
        `${where} tool`,
        first.tools,
        next.tools,
        Math.max(first.tools.length, next.tools.length),
      );
    if (change) return change;
  }
}

function historyChange(format: Format, requests: readonly Sent[]): string | undefined {
  for (const [i, next] of requests.slice(1).entries()) {
    const previous = requests[i] as Sent;
    const where = `${format.name}, request ${i + 2}: message`;
    const change = firstChange(where, previous.messages, next.messages);
    if (change) return change;
  }
}

async function runSession(format: Format, alter?: Alter): Promise<readonly Sent[]> {
  const root = tempDir();
  const file = path.join(root, "a.txt");
  await writeFile(file, "old\n");
  const { provider, sent } = connect(format, TURNS, alter);
  const session = new Session({
    workspace: new Workspace(root),
    registry: createRegistry(
      createTools({ rgPath: resolveRipgrep(), executor: new LocalExecutor() }),
    ),
    providers: { create: () => provider, activate: async () => undefined },
    initial: { provider: "test", model: "m" },
    date: "2026-12-29",
  });
  expect((await session.submit("Edit a.txt.")).kind).toBe("done");
  expect((await session.submit("Thanks.")).kind).toBe("done");
  expect(await Bun.file(file).text()).toBe("new\n");
  return sent();
}

const RUNS = [
  { prompt: "Fix the bug.", day: 6, instructions: "Use bun." },
  { prompt: "Add a test.", day: 7, instructions: "Use tabs." },
];

async function runTwice(format: Format, alter?: Alter): Promise<readonly Sent[]> {
  const requests: Sent[] = [];
  for (const [i, { prompt, day, instructions }] of RUNS.entries()) {
    const base = tempDir();
    const root = path.join(base, "repo");
    const config = path.join(base, "config.json");
    await mkdir(root);
    await writeFile(path.join(root, "AGENTS.md"), instructions);
    await writeFile(
      config,
      JSON.stringify({
        provider: "example",
        model: "m",
        providers: { example: { baseUrl: "https://api.test/v1", apiKeyEnv: "SIFT_TEST_KEY" } },
      }),
    );
    const { provider, sent } = connect(format, [{ text: "ok" }], (body) => alter?.(body, i + 1));
    const stderr = new MemoryStream();
    const code = await runCli({
      argv: ["-p", prompt, "--config", config],
      env: { XDG_STATE_HOME: base, XDG_CONFIG_HOME: base, SIFT_TEST_KEY: "test-key" },
      cwd: root,
      stdout: new MemoryStream(),
      stderr,
      stdinIsTTY: false,
      signals: new FakeSignals(),
      exit: () => {},
      now: () => new Date(2026, 11, day, 9, 30),
      createProvider: () => provider,
    });
    expect({ code, stderr: stderr.text }).toEqual({ code: 0, stderr: "" });
    const [request] = sent() as [Sent];
    for (const value of [prompt, root, `2026-12-0${day}`, instructions]) {
      expect(request.messages[0]).toContain(value);
    }
    requests.push(request);
  }
  return requests;
}

test.concurrent.each(FORMATS)("$name: a session only appends to its requests", async (format) => {
  const requests = await runSession(format);
  expect(fixedPartChange(format, requests)).toBeUndefined();
  expect(historyChange(format, requests)).toBeUndefined();
  expect(requests.at(-1)?.messages.join("\n")).toContain(format.replayed);
});

test.concurrent.each(FORMATS)(
  "$name: separate runs send the same system prompt and tools",
  async (format) => {
    expect(fixedPartChange(format, await runTwice(format))).toBeUndefined();
  },
);

test.concurrent("an edited earlier message is reported", async () => {
  const requests = await runSession(CHAT, (body, n) => {
    const messages = body.messages as { content: string }[];
    if (n === 3 && messages[3]) messages[3].content += " ";
  });
  expect(historyChange(CHAT, requests)).toStartWith(
    "Chat Completions, request 3: message 3 changed\n",
  );
});

test.concurrent("a tool with reordered keys is reported", async () => {
  const requests = await runTwice(CHAT, (body, n) => {
    const tools = body.tools as object[];
    if (n === 2) tools[1] = Object.fromEntries(Object.entries(tools[1] ?? {}).reverse());
  });
  expect(fixedPartChange(CHAT, requests)).toStartWith(
    "Chat Completions, request 2: tool 2 changed\n",
  );
});
