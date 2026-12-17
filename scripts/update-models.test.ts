import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateModels } from "./update-models";

let dir: string;
let output: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sift-catalog-"));
  output = join(dir, "catalog.json");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const metadata = {
  reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "max"] }],
  cost: { input: 1 },
  limit: { context: 128000 },
};
const deepseek = { models: { flash: metadata } };

test("extract only explicit efforts in stable model order, preserving level order", async () => {
  await updateModels(
    {
      deepseek,
      openai: {
        models: {
          z: metadata,
          skip: { reasoning: true },
          "text-embedding-3-small": { limit: { context: 8191 } },
          "a/b": metadata,
        },
      },
      other: deepseek,
    },
    output,
  );
  const first = await Bun.file(output).text();
  expect(JSON.parse(first)).toEqual({
    "api.openai.com": {
      "a/b": { efforts: ["low", "max"], contextWindow: 128000 },
      z: { efforts: ["low", "max"], contextWindow: 128000 },
    },
    "api.deepseek.com": { flash: { efforts: ["low", "max"], contextWindow: 128000 } },
  });
  await updateModels({ openai: { models: { "a/b": metadata, z: metadata } }, deepseek }, output);
  expect(await Bun.file(output).text()).toBe(first);
});

test("missing providers, empty extraction and invalid levels leave the last snapshot intact", async () => {
  await Bun.write(output, "previous");
  for (const input of [
    { deepseek },
    { deepseek, openai: { models: { empty: {} } } },
    {
      deepseek,
      openai: {
        models: { good: metadata, bad: { reasoning_options: [{ type: "effort", values: [1] }] } },
      },
    },
  ]) {
    await expect(updateModels(input, output)).rejects.toThrow();
    expect(await Bun.file(output).text()).toBe("previous");
  }
});
