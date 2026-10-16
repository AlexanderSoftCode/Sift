import { describe, test, expect } from "bun:test";
import { ToolDefinition } from "../provider/types";
import { ReadFileArgs, readFileTool } from "./read_file"

describe("readFileTool definition", () => {
  test("satisfies canonical ToolDefinition envelope schema", () => {
    expect(() => ToolDefinition.parse(readFileTool)).not.toThrow();
  });
});

describe("readFileArgs argument parsing and validation", () => {
  test("requires 'path' and treats other fields as optional", () => {
    const validMinimal = ReadFileArgs.safeParse({ path: "src/index.ts" });
    expect(validMinimal.success).toBe(true);

    const missingPath = ReadFileArgs.safeParse({});
    expect(missingPath.success).toBe(false);

    const missingPathWithOptionals = ReadFileArgs.safeParse({
      offset: 1,
      limit: 10,
    });
    expect(missingPathWithOptionals.success).toBe(false);
  });
});
