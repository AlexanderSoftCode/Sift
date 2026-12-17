import { expect, test } from "bun:test";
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
          visibility: "list",
          supported_reasoning_levels: [{ effort: "low", description: "Fast" }, { effort: "high" }],
          default_reasoning_level: "low",
        },
      ],
    }),
  ).toEqual([{ id: "a", name: "A", efforts: ["low", "high"], defaultEffort: "low" }]);
});
test.each([401, 429, 500])("HTTP %i only retries one authorization failure", async (status) => {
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
  await expect(result).rejects.toThrow(`HTTP ${status}`);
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
test("reported efforts override documented defaults and switching never clamps", () => {
  const model = { id: "gpt-6.3-astra" };
  const openai = "https://api.openai.com/v1";
  expect(effortLevels(model, openai)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(effortLevels(model, baseUrl)).toBeUndefined();
  const levels = effortLevels({ ...model, efforts: ["low", "high"] }, openai);
  expect(compatibleEffort("high", levels)).toBe("high");
  expect(compatibleEffort("max", levels)).toBeUndefined();
  expect(compatibleEffort("high", undefined)).toBeUndefined();
  expect(
    effortLevels({ id: "deepseek-flash", efforts: ["low", "max"] }, "https://api.deepseek.com/v1"),
  ).toEqual(["none", "low", "max"]);
});

test("unset effort preserves exact wire bodies and explicit effort leaves the input prefix intact", async () => {
  const bodies: string[] = [];
  for (const Client of [OpenAICompatProvider, ResponsesProvider]) {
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
    `${chat},"reasoning_effort":"high"}`,
    `${plan}}`,
    `${plan},"reasoning":{"effort":"high"}}`,
  ]);
});
