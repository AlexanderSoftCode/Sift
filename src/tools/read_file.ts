import { z } from "zod";
import { ToolDefinition } from "../provider/types";
// Validates arguments a model sends back
export const ReadFileArgs = z.object({
  path: z.string(),

  offset: z
    .number()
    .int()
    .gt(0)
    .optional()
    .describe("Line number to start reading (1-based)"),

  limit: z
    .number()
    .int()
    .gt(0)
    .optional()
    .describe("Maximum number of lines to read (e.g., offset 1 and limit 10 returns lines 1-10)"),
});

export const readFileTool: ToolDefinition = {
  type: "function",
  function: {
    name: "read_file",
    description:
      "Read file contents and return as numbered lines." +
      "Large files are capped; use `offset` and `limit` to page through sections when reading large files." +
      "Use this instead of running 'grep' or 'cat' through bash. " +
      "Paths are relative to the working directory and cannot venture outside it.",
    parameters: z.toJSONSchema(ReadFileArgs),
  },
};
