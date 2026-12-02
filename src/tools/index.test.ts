import { describe, expect, test } from "bun:test";
import { LocalExecutor } from "../exec/local";
import { ToolDefinition } from "../provider/types";
import { createTools } from "./index";
import { createRegistry } from "./registry";
import { resolveRipgrep } from "./ripgrep";

describe("createTools", () => {
  const tools = createTools({ rgPath: resolveRipgrep(), executor: new LocalExecutor() });

  test("returns the six tools in a fixed order", () => {
    expect(tools.map((t) => t.name)).toEqual([
      "read_file",
      "edit_file",
      "write_file",
      "glob",
      "grep",
      "bash",
    ]);
  });

  test("only the read-only tools run in parallel", () => {
    expect(tools.filter((t) => t.parallel).map((t) => t.name)).toEqual([
      "read_file",
      "glob",
      "grep",
    ]);
  });

  test("the tools register together and every definition is valid", () => {
    const registry = createRegistry(tools);
    expect(registry.definitions.length).toBe(6);
    for (const def of registry.definitions) {
      expect(() => ToolDefinition.parse(def)).not.toThrow();
    }
  });

  test("two calls give byte-identical definitions", () => {
    const again = createTools({ rgPath: resolveRipgrep(), executor: new LocalExecutor() });
    expect(JSON.stringify(createRegistry(again).definitions)).toBe(
      JSON.stringify(createRegistry(tools).definitions),
    );
  });
});
