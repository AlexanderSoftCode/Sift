import { expect, test } from "bun:test";
import catalog from "./catalog.json";
import { compatibleEffort, effortLevels } from "./effort";
import { listModels } from "./models";
import { OpenAICompatProvider } from "./openai";
import { ResponsesProvider } from "./responses";

const baseUrl = "https://example.test/v1/";
const signal = new AbortController().signal;
function discover(data: unknown) {
  return listModels(
    { baseUrl, getApiKey: () => "fixture", fetch: async () => Response.json(data) },
    signal,
  );
}
test("model discovery preserves order and usable ids despite bad optional metadata", async () => {
  const models = await discover({
    data: [
      {
        id: "z",
        name: "Z",
        context_window: 100,
        effort: { supported_levels: ["high", "max"], default_level: "high" },
      },
      null,
      { id: "" },
      { id: "org/a", context_window: "bad", effort: false },
    ],
  });
  expect(models).toEqual([
    { id: "z", name: "Z", contextWindow: 100, efforts: ["high", "max"], defaultEffort: "high" },
    { id: "org/a" },
  ]);
  expect(await discover({ data: [] })).toEqual([]);
  await expect(discover({ data: {} })).rejects.toThrow("unrecognized model list");
});
test("plan discovery keeps listed slugs and extracts level objects", async () => {
  expect(
    await discover({
      models: [
        { slug: "hidden", visibility: "hide" },
        {
          slug: "a",
          display_name: "A",
          context_window: 272000,
          max_context_window: 872000,
          visibility: "list",
          supported_reasoning_levels: [{ effort: "low", description: "Fast" }, { effort: "high" }],
          default_reasoning_level: "low",
        },
      ],
    }),
  ).toEqual([
    {
      id: "a",
      name: "A",
      contextWindow: 272000,
      maxContextWindow: 872000,
      efforts: ["low", "high"],
      defaultEffort: "low",
      descriptions: { low: "Fast" },
    },
  ]);
});
test.each([
  [401, "auth"],
  [404, "not_found"],
  [429, "rate_limit"],
  [500, "server"],
] as const)("HTTP %i only retries one authorization failure", async (status, kind) => {
  const calls: string[] = [];
  const result = listModels(
    {
      baseUrl,
      getApiKey: ({ force }) => (force ? "new" : "old"),
      fetch: async (url, init) => {
        expect(url).toBe("https://example.test/v1/models");
        calls.push(new Headers(init.headers).get("authorization") ?? "");
        return new Response("private", { status });
      },
    },
    signal,
  );
  await expect(result).rejects.toMatchObject({ status, kind, retryable: false });
  expect(calls).toEqual(status === 401 ? ["Bearer old", "Bearer new"] : ["Bearer old"]);
});
test("cancel while credentials are pending skips fetch", async () => {
  const controller = new AbortController();
  let fetched = false;
  const result = listModels(
    {
      baseUrl,
      getApiKey: () => new Promise(() => {}),
      fetch: async () => {
        fetched = true;
        return Response.json({ data: [] });
      },
    },
    controller.signal,
  );
  controller.abort();
  await expect(result).rejects.toMatchObject({ kind: "cancelled" });
  expect(fetched).toBe(false);
});
test("only exact host and model matches use bundled fallback levels", () => {
  for (const [host, models] of Object.entries(catalog)) {
    for (const [id, metadata] of Object.entries(models)) {
      expect(effortLevels({ id }, `https://${host}/v1`)).toEqual(
        "efforts" in metadata ? metadata.efforts : undefined,
      );
      expect(effortLevels({ id }, baseUrl)).toBeUndefined();
      expect(effortLevels({ id, efforts: ["custom"] }, `https://${host}/v1`)).toEqual(["custom"]);
    }
  }
  const openai = "https://api.openai.com/v1";
  expect(effortLevels({ id: "unknown" }, openai)).toBeUndefined();
  expect(effortLevels({ id: "constructor" }, openai)).toBeUndefined();
});

test("reported efforts take precedence and switching never clamps", () => {
  const model = { id: "gpt-6.3-astra" };
  const openai = "https://api.openai.com/v1";
  const levels = effortLevels({ ...model, efforts: ["low", "high"] }, openai);
  expect(compatibleEffort("high", levels)).toBe("high");
  expect(compatibleEffort("max", levels)).toBeUndefined();
  expect(compatibleEffort("high", undefined)).toBeUndefined();
  expect(
    effortLevels({ id: "deepseek-flash", efforts: ["low", "max"] }, "https://api.deepseek.com/v1"),
  ).toEqual(["low", "max"]);
});

test("unset effort preserves exact wire bodies and explicit effort leaves the input prefix intact", async () => {
  const bodies: string[] = [];
  for (const Client of [OpenAICompatProvider, ResponsesProvider]) {
    for (const effort of [undefined, "  ", "high"]) {
      const client = new Client({
        baseUrl,
        model: "m",
        effort,
        getApiKey: () => "fake",
        fetch: async (_, init) => {
          bodies.push(String(init.body));
          return new Response(null, { status: 400 });
        },
      });
      const stream = client.stream(
        {
          messages: [
            { role: "system", content: "sys" },
            { role: "user", content: "hi" },
          ],
          tools: [],
        },
        signal,
      );
      await expect(stream.next()).rejects.toMatchObject({ status: 400 });
    }
  }
  const chat =
    '{"model":"m","messages":[{"role":"system","content":"sys"},{"role":"user","content":"hi"}],"stream":true,"stream_options":{"include_usage":true}';
  const plan =
    '{"model":"m","instructions":"sys","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}],"store":false,"include":["reasoning.encrypted_content"],"stream":true';
  expect(bodies).toEqual([
    `${chat}}`,
    `${chat}}`,
    `${chat},"reasoning_effort":"high"}`,
    `${plan}}`,
    `${plan}}`,
    `${plan},"reasoning":{"effort":"high"}}`,
  ]);
});

test("failed body cleanup does not prevent a forced refresh", async () => {
  const models = await listModels(
    {
      baseUrl,
      getApiKey: ({ force }) => (force ? "new" : "old"),
      fetch: async (_, init) => {
        if (new Headers(init.headers).get("authorization") === "Bearer new")
          return Response.json({ data: [{ id: "ok" }] });
        return new Response(
          new ReadableStream({
            cancel() {
              throw new Error("broken connection");
            },
          }),
          { status: 401 },
        );
      },
    },
    signal,
  );
  expect(models).toEqual([{ id: "ok" }]);
});

test("discovery deadline also bounds pending credential refresh", async () => {
  const result = listModels(
    { baseUrl, timeoutMs: 10, getApiKey: () => new Promise(() => {}) },
    signal,
  );
  await expect(result).rejects.toMatchObject({ kind: "timeout", retryable: false });
});

test("changing effort preserves serialized tools and the full reasoning replay prefix", async () => {
  for (const Client of [OpenAICompatProvider, ResponsesProvider]) {
    const chat = Client === OpenAICompatProvider;
    const bodies: string[] = [];
    const origin = `${baseUrl}${chat ? "chat/completions" : "responses"}#m`;
    for (const effort of [undefined, "high"]) {
      const client = new Client({
        baseUrl,
        model: "m",
        effort,
        getApiKey: () => "fake",
        fetch: async (_, init) => {
          bodies.push(String(init.body));
          return new Response(null, { status: 400 });
        },
      });
      const stream = client.stream(
        {
          messages: [
            { role: "system", content: "stable" },
            { role: "user", content: "first" },
            {
              role: "assistant",
              content: null,
              origin,
              reasoning_content: "private reasoning",
              responsesItems: [
                { type: "reasoning", encrypted_content: "sealed" },
                { type: "function_call", call_id: "c", name: "ping", arguments: "{}" },
              ],
              tool_calls: [
                { id: "c", type: "function", function: { name: "ping", arguments: "{}" } },
              ],
            },
            { role: "tool", tool_call_id: "c", content: "pong" },
            { role: "assistant", content: "done", origin },
            { role: "user", content: "next" },
          ],
          tools: [
            {
              type: "function",
              function: { name: "ping", description: "ping", parameters: { type: "object" } },
            },
          ],
        },
        signal,
      );
      await expect(stream.next()).rejects.toMatchObject({ status: 400 });
    }
    expect(bodies[0]).toContain(chat ? "private reasoning" : "sealed");
    expect(bodies[0]).toContain('"tools":[');
    expect(bodies[1]).toStartWith(`${bodies[0]?.slice(0, -1)},`);
  }
});
