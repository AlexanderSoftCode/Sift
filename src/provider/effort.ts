import type { ModelInfo } from "./models";

// https://developers.openai.com/api/docs/models/gpt-6.3-astra
const documented = new Map<string, readonly string[]>([
  ["gpt-6.3-astra", ["low", "medium", "high", "xhigh", "max"]],
]);

export function effortLevels(model: ModelInfo, baseUrl: string): readonly string[] | undefined {
  const host = new URL(baseUrl).hostname;
  if (
    host === "api.deepseek.com" &&
    model.id === "deepseek-flash" &&
    model.efforts &&
    !model.efforts.includes("none")
  ) {
    // The endpoint accepts none even when discovery omits it.
    return ["none", ...model.efforts];
  }
  return model.efforts ?? (host === "api.openai.com" ? documented.get(model.id) : undefined);
}
export function compatibleEffort(
  effort: string | undefined,
  levels: readonly string[] | undefined,
) {
  return effort !== undefined && levels?.includes(effort) ? effort : undefined;
}
