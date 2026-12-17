import { rename, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Selection } from "./providers";

const text = z.string().trim().min(1);
const entry = z.strictObject({
  selection: z.strictObject({ provider: text, model: text }).optional(),
  efforts: z.record(text, z.record(text, text)).optional(),
});
const schema = z.strictObject({ version: z.literal(1), configs: z.record(text, entry) });
type Data = z.infer<typeof schema>;
type Entry = z.infer<typeof entry>;

export class Defaults {
  private readonly file: string;
  private readonly key: string;
  private value: Entry = {};
  constructor(
    configPath: string,
    private fallback: Selection,
  ) {
    this.file = path.join(path.dirname(configPath), "defaults.json");
    this.key = path.basename(configPath);
  }
  get model() {
    return this.value.selection ?? this.fallback;
  }
  effort({ provider, model }: Selection) {
    const saved = this.value.efforts?.[provider]?.[model];
    return typeof saved === "string" ? saved : undefined;
  }
  private async read(): Promise<Data> {
    try {
      return schema.parse(await Bun.file(this.file).json());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, configs: {} };
      throw new Error(`Cannot read valid defaults from ${this.file}`, { cause: err });
    }
  }
  async load(warnings: string[]) {
    try {
      const data = await this.read();
      this.value = Object.hasOwn(data.configs, this.key) ? (data.configs[this.key] ?? {}) : {};
    } catch (err) {
      warnings.push((err as Error).message);
    }
  }
  async save(kind: "model" | "effort", { provider, model, effort }: Selection) {
    const data = await this.read();
    const next = { ...data.configs[this.key] };
    if (kind === "model") next.selection = { provider, model };
    else {
      const levels = { ...next.efforts?.[provider] };
      if (effort) levels[model] = effort;
      else delete levels[model];
      next.efforts = { ...next.efforts, [provider]: levels };
    }
    data.configs = { ...data.configs, [this.key]: next };
    const temp = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      await Bun.write(temp, `${JSON.stringify(schema.parse(data), null, 2)}\n`);
      await rename(temp, this.file);
      this.value = next;
    } finally {
      await rm(temp, { force: true });
    }
  }
}
