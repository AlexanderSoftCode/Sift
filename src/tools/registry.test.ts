import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ToolCall } from "../provider/types";
import { ToolError } from "./errors";
import { readFileTool } from "./read_file";
import { ReadTracker } from "./read_tracker";
import { createRegistry, defineTool, type ToolContext } from "./registry";
import { Workspace } from "./workspace";

let tmp: string;
let ctx: ToolContext;

beforeEach(async () => {
  tmp = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-registry-")));
  ctx = { ws: new Workspace(tmp), reads: new ReadTracker() };
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function call(name: string, args: string): ToolCall {
  return {
    id: "call_1",
    type: "function",
    function: { name, arguments: args },
  };
}

const probe = defineTool({
  name: "probe",
  description: "test tool",
  args: z.object({ mode: z.enum(["ok", "tool_error", "bug"]) }),
  execute: async (_ctx, args) => {
    if (args.mode === "tool_error") {
      throw new ToolError("probe: expected failure", {
        cause: new Error(`/abs/${tmp}`),
      });
    }
    if (args.mode === "bug") throw new TypeError("real bug");
    return "ok";
  },
});

const registry = createRegistry([readFileTool, probe]);

describe("createRegistry", () => {
  test("definitions keep registration order (byte-stable prefix)", () => {
    expect(registry.definitions.map((d) => d.function.name)).toEqual(["read_file", "probe"]);
  });

  test("rejects two tools with the same name", () => {
    expect(() => createRegistry([probe, probe])).toThrow("duplicate tool name: probe");
  });
});

describe("dispatch", () => {
  test("passes validated, typed args through and returns the tool's output", async () => {
    await Bun.write(path.join(tmp, "a.txt"), "hello\n");
    const result = await registry.dispatch(ctx, call("read_file", '{"path":"a.txt"}'));
    expect(result).toEqual({ content: "1\thello" });
  });

  test("an unknown tool name lists the available tools", async () => {
    const result = await registry.dispatch(ctx, call("nope", "{}"));
    expect(result.error).toBe("unknown_tool");
    expect(result.content).toBe("error: unknown tool nope; available tools: read_file, probe");
  });

  test("malformed JSON arguments are an invalid_args error", async () => {
    const result = await registry.dispatch(ctx, call("read_file", '{"path":'));
    expect(result.error).toBe("invalid_args");
    expect(result.content).toBe("error: read_file: arguments are not valid JSON");
  });

  test("schema violations are an invalid_args error naming the field, and the tool never runs", async () => {
    const result = await registry.dispatch(ctx, call("read_file", '{"path":"a.txt","offset":0}'));
    expect(result.error).toBe("invalid_args");
    expect(result.content).toStartWith("error: read_file: invalid arguments\n");
    expect(result.content).toContain("offset");
  });

  test("a ToolError becomes an error result with its message only, never its cause", async () => {
    const result = await registry.dispatch(ctx, call("probe", '{"mode":"tool_error"}'));
    expect(result).toEqual({
      content: "error: probe: expected failure",
      error: "tool_error",
    });
    expect(result.content).not.toContain(tmp);
  });

  test("a real tool's ToolError (missing file) comes through the same way", async () => {
    const result = await registry.dispatch(ctx, call("read_file", '{"path":"missing.txt"}'));
    expect(result).toEqual({
      content: "error: read_file: file not found: missing.txt",
      error: "tool_error",
    });
  });

  test("any other error is a bug and is rethrown, not shown to the model", async () => {
    await expect(registry.dispatch(ctx, call("probe", '{"mode":"bug"}'))).rejects.toThrow(
      TypeError,
    );
  });
});

describe("parallel flag", () => {
  const sequential = defineTool({
    name: "sequential",
    description: "test tool",
    args: z.object({}),
    execute: async () => "ok",
  });
  const parallel = defineTool({
    name: "parallel",
    description: "test tool",
    args: z.object({}),
    parallel: true,
    execute: async () => "ok",
  });

  test("defineTool defaults parallel to false", () => {
    expect(sequential.parallel).toBe(false);
    expect(parallel.parallel).toBe(true);
  });

  test("isParallel reports the tool's flag and treats unknown names as not parallel", () => {
    const reg = createRegistry([sequential, parallel]);
    expect(reg.isParallel("parallel")).toBe(true);
    expect(reg.isParallel("sequential")).toBe(false);
    expect(reg.isParallel("missing")).toBe(false);
  });

  test("the parallel flag stays out of the advertised definition", () => {
    expect(parallel.definition).toEqual({
      type: "function",
      function: {
        name: "parallel",
        description: "test tool",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    });
  });
});
