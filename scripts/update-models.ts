import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const hosts = { openai: "api.openai.com", deepseek: "api.deepseek.com" };
const nonChat = /^(text-embedding-|tts-|dall-e-|whisper-|gpt-image-|omni-moderation-)/;
const model = z.object({
  limit: z.object({ context: z.number().int().positive() }).optional().catch(undefined),
  reasoning_options: z
    .array(z.object({ type: z.string(), values: z.unknown().optional() }))
    .optional(),
});
const provider = z.object({ models: z.record(z.string().min(1), model) });
const source = z.object({ openai: provider, deepseek: provider });
const levels = z.array(z.string().regex(/^[a-z0-9_-]+$/)).min(1);

interface Metadata {
  efforts?: string[];
  contextWindow?: number;
}
export async function updateModels(raw: unknown, output: string) {
  const data = source.parse(raw);
  const catalog: Record<string, Record<string, Metadata>> = {};
  for (const name of Object.keys(hosts) as (keyof typeof hosts)[]) {
    const entries: [string, Metadata][] = [];
    const models = data[name].models;
    for (const id of Object.keys(models).sort()) {
      if (nonChat.test(id)) continue;
      const effort = models[id]?.reasoning_options?.find((option) => option.type === "effort");
      const contextWindow = models[id]?.limit?.context;
      if (effort || contextWindow)
        entries.push([
          id,
          { efforts: effort ? levels.parse(effort.values) : undefined, contextWindow },
        ]);
    }
    if (!entries.some(([, value]) => value.efforts))
      throw new Error(`No effort levels for ${name}`);
    catalog[hosts[name]] = Object.fromEntries(entries);
  }

  // Format before replacing the snapshot so a failed update cannot truncate it.
  const formatted = Bun.spawnSync(
    [process.execPath, "x", "--no-install", "biome", "format", "--stdin-file-path=catalog.json"],
    { stdin: Buffer.from(JSON.stringify(catalog)) },
  );
  if (!formatted.success) throw new Error(formatted.stderr.toString());
  const file = Bun.file(output);
  if ((await file.exists()) && (await file.text()) === formatted.stdout.toString()) return;
  const temp = `${output}.${crypto.randomUUID()}.tmp`;
  try {
    await Bun.write(temp, formatted.stdout);
    await rename(temp, output);
  } finally {
    await rm(temp, { force: true });
  }
}

if (import.meta.main) {
  const response = await fetch("https://models.dev/api.json", {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`models.dev returned HTTP ${response.status}`);
  await updateModels(await response.json(), join(import.meta.dir, "../src/provider/catalog.json"));
}
