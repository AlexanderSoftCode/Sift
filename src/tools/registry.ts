import { z } from "zod";
import type { ToolCall, ToolDefinition } from "../provider/types";
import { ToolError } from "./errors";
import type { Workspace } from "./workspace";

// A tool is its wire definition, the schema that validates its arguments, and a plain
// async function over already-validated, typed arguments. Executors never see raw
// model output, so script mode (v1.x) can call them directly with typed args.
export interface Tool<A extends z.ZodType = z.ZodType> {
  readonly name: string;
  readonly definition: ToolDefinition;
  readonly args: A;
  // Method syntax (not a property arrow) so a Tool<typeof ReadFileArgs> fits in a
  // Tool[] registry: TypeScript checks method parameters bivariantly.
  execute(ws: Workspace, args: z.infer<A>): Promise<string>;
}

// Why a dispatch failed; the repair loop (M5) retries only "invalid_args".
export type DispatchError = "unknown_tool" | "invalid_args" | "tool_error";

export interface DispatchResult {
  readonly content: string;
  readonly error?: DispatchError;
}

export interface ToolRegistry {
  // In registration order, so the prompt prefix stays byte-stable across runs
  readonly definitions: readonly ToolDefinition[];
  dispatch(ws: Workspace, call: ToolCall): Promise<DispatchResult>;
}

// Builds the definition from the args schema, so the JSON schema the model sees and
// the schema dispatch validates against can never drift apart.
export function defineTool<A extends z.ZodType>(spec: {
  name: string;
  description: string;
  args: A;
  execute: (ws: Workspace, args: z.infer<A>) => Promise<string>;
}): Tool<A> {
  return {
    name: spec.name,
    args: spec.args,
    execute: spec.execute,
    definition: {
      type: "function",
      function: {
        name: spec.name,
        description: spec.description,
        parameters: z.toJSONSchema(spec.args),
      },
    },
  };
}

export function createRegistry(tools: readonly Tool[]): ToolRegistry {
  const byName = new Map<string, Tool>();
  for (const tool of tools) {
    if (byName.has(tool.name)) {
      throw new Error(`duplicate tool name: ${tool.name}`);
    }
    byName.set(tool.name, tool);
  }

  return {
    definitions: tools.map((tool) => tool.definition),

    async dispatch(ws, call) {
      const name = call.function.name;
      const tool = byName.get(name);
      if (!tool) {
        const known = [...byName.keys()].join(", ");
        return {
          content: `error: unknown tool ${name}; available tools: ${known}`,
          error: "unknown_tool",
        };
      }

      let raw: unknown;
      try {
        raw = JSON.parse(call.function.arguments);
      } catch {
        return { content: `error: ${name}: arguments are not valid JSON`, error: "invalid_args" };
      }

      const parsed = tool.args.safeParse(raw);
      if (!parsed.success) {
        return {
          content: `error: ${name}: invalid arguments\n${z.prettifyError(parsed.error)}`,
          error: "invalid_args",
        };
      }

      try {
        return { content: await tool.execute(ws, parsed.data) };
      } catch (err) {
        // Expected failures become a tool result the model can act on. err.cause stays
        // out of context; the event log (M1) records it. Anything else is a real bug.
        if (err instanceof ToolError) {
          return { content: `error: ${err.message}`, error: "tool_error" };
        }
        throw err;
      }
    },
  };
}
