import { z } from "zod";
import type { ToolCall, ToolDefinition } from "../provider/types";
import { ToolError } from "./errors";
import type { ReadTracker } from "./read_tracker";
import type { Workspace } from "./workspace";

export interface FileChange {
  readonly path: string;
  readonly absPath: string;
  readonly kind: "edit" | "create" | "overwrite";
  /** Exactly what is on disk, line endings and BOM included */
  readonly before: string;
  readonly after: string;
  readonly beforeHash?: string;
  readonly afterHash: string;
  readonly startLine?: number;
}

export interface ToolContext {
  readonly ws: Workspace;
  readonly reads: ReadTracker;
  readonly signal?: AbortSignal;
  readonly onFileChange?: (change: FileChange) => void;
}
export interface Tool<A extends z.ZodType = z.ZodType> {
  readonly name: string;
  readonly definition: ToolDefinition;
  readonly args: A;
  readonly parallel: boolean;
  // Method syntax: parameters are checked bivariantly, so Tool<typeof X> fits in Tool[].
  execute(ctx: ToolContext, args: z.infer<A>): Promise<string>;
}

export type DispatchError = "unknown_tool" | "invalid_args" | "tool_error";

export interface DispatchResult {
  readonly content: string;
  readonly error?: DispatchError;
  readonly change?: FileChange;
}

export interface ToolRegistry {
  readonly definitions: readonly ToolDefinition[];
  dispatch(ctx: ToolContext, call: ToolCall): Promise<DispatchResult>;
  isParallel(name: string): boolean;
}

export function defineTool<A extends z.ZodType>(spec: {
  name: string;
  description: string;
  args: A;
  execute: (ctx: ToolContext, args: z.infer<A>) => Promise<string>;
  parallel?: boolean;
}): Tool<A> {
  const { $schema: _, ...parameters } = z.toJSONSchema(spec.args);
  return {
    name: spec.name,
    args: spec.args,
    execute: spec.execute,
    parallel: spec.parallel ?? false,
    definition: {
      type: "function",
      function: {
        name: spec.name,
        description: spec.description,
        parameters,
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

    async dispatch(ctx, call) {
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
        return {
          content: `error: ${name}: arguments are not valid JSON`,
          error: "invalid_args",
        };
      }

      const parsed = tool.args.safeParse(raw);
      if (!parsed.success) {
        return {
          content: `error: ${name}: invalid arguments\n${z.prettifyError(parsed.error)}`,
          error: "invalid_args",
        };
      }

      let change: FileChange | undefined;
      const callCtx: ToolContext = {
        ...ctx,
        onFileChange(c) {
          change = c;
          ctx.onFileChange?.(c);
        },
      };

      try {
        const content = await tool.execute(callCtx, parsed.data);
        return change ? { content, change } : { content };
      } catch (err) {
        if (err instanceof ToolError) {
          return { content: `error: ${err.message}`, error: "tool_error" };
        }
        throw err;
      }
    },
    isParallel(name) {
      return byName.get(name)?.parallel ?? false;
    },
  };
}
