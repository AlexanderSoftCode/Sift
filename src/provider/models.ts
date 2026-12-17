import { z } from "zod";
import { kindFromStatus } from "./retry";
import { APIError } from "./errors";
import { getApiKey, resolveTransport, type TransportOptions } from "./openai";

export interface ModelInfo {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly maxContextWindow?: number;
  readonly efforts?: readonly string[];
  readonly descriptions?: Readonly<Record<string, string>>;
  readonly defaultEffort?: string;
}
const label = z.string().trim().min(1);
const optionalLabel = label.optional().catch(undefined);
const context = z.number().int().positive().optional().catch(undefined);
const levels = z.array(label).nonempty().optional().catch(undefined);
const entry = z.object({
  id: label,
  name: optionalLabel,
  context_window: context,
  effort: z
    .object({ supported_levels: levels, default_level: optionalLabel })
    .optional()
    .catch(undefined),
});
const planEntry = z.object({
  slug: label,
  display_name: optionalLabel,
  visibility: z.literal("list"),
  max_context_window: context,
  context_window: context,
  supported_reasoning_levels: z
    .array(z.object({ effort: label, description: optionalLabel }))
    .nonempty()
    .optional()
    .catch(undefined),
  default_reasoning_level: optionalLabel,
});
const envelope = z.union([
  z.object({ data: z.array(z.unknown()) }),
  z.object({ models: z.array(z.unknown()) }),
]);

function parseModels(raw: unknown): ModelInfo[] {
  const result = envelope.safeParse(raw);
  if (!result.success) throw new APIError("bad_request", "unrecognized model list");
  const models: ModelInfo[] = [];
  if ("data" in result.data) {
    for (const row of result.data.data) {
      const parsed = entry.safeParse(row);
      if (!parsed.success) continue;
      const m = parsed.data;
      models.push({
        id: m.id,
        name: m.name,
        contextWindow: m.context_window,
        efforts: m.effort?.supported_levels,
        defaultEffort: m.effort?.default_level,
      });
    }
  } else {
    for (const row of result.data.models) {
      const parsed = planEntry.safeParse(row);
      if (!parsed.success) continue;
      const m = parsed.data;
      models.push({
        id: m.slug,
        maxContextWindow: m.max_context_window,
        name: m.display_name,
        contextWindow: m.context_window,
        efforts: m.supported_reasoning_levels?.map((level) => level.effort),
        defaultEffort: m.default_reasoning_level,
        descriptions: m.supported_reasoning_levels?.some((l) => l.description)
          ? Object.fromEntries(
              (m.supported_reasoning_levels ?? []).flatMap((l) =>
                l.description ? [[l.effort, l.description]] : [],
              ),
            )
          : undefined,
      });
    }
  }
  return models;
}

export async function listModels(
  opts: Pick<TransportOptions, "getApiKey" | "fetch"> & {
    readonly baseUrl: string;
    readonly timeoutMs?: number;
  },
  cancel: AbortSignal,
): Promise<readonly ModelInfo[]> {
  const transport = resolveTransport(opts);
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(opts.timeoutMs ?? 10_000)]);
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/models`;
  try {
    let force = false;
    while (true) {
      const key = await getApiKey(transport, signal, force);
      const response = await transport.fetch(url, {
        headers: { Authorization: `Bearer ${key}` },
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 401 && !force) {
          force = true;
          continue;
        }
        throw new APIError(
          kindFromStatus(response.status),
          `could not list models (HTTP ${response.status})`,
          { status: response.status, retryable: false },
        );
      }
      const raw: unknown = await response.json();
      signal.throwIfAborted();
      return parseModels(raw);
    }
  } catch (err) {
    if (cancel.aborted) throw new APIError("cancelled", "model discovery cancelled");
    if (signal.aborted)
      throw new APIError("timeout", "model discovery timed out", { retryable: false });
    if (err instanceof APIError) throw err;
    if (err instanceof SyntaxError) throw new APIError("bad_request", "invalid JSON in model list");
    throw new APIError("network", "could not fetch models", { cause: err, retryable: false });
  }
}
