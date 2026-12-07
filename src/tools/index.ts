import type { Executor } from "../exec/executor";
import { createBashTool } from "./bash";
import { editFileTool } from "./edit_file";
import { createGlobTool } from "./glob";
import { createGrepTool } from "./grep";
import { readFileTool } from "./read_file";
import type { Tool } from "./registry";
import { writeFileTool } from "./write_file";

export interface CreateToolsOptions {
  readonly rgPath: string;
  readonly executor: Executor;
  /** Env vars bash removes from each command, on top of the built-in provider key names */
  readonly credentialEnvNames?: readonly string[];
}

export function createTools(options: CreateToolsOptions): Tool[] {
  return [
    readFileTool,
    editFileTool,
    writeFileTool,
    createGlobTool(options.rgPath),
    createGrepTool(options.rgPath),
    createBashTool(options.executor, options.credentialEnvNames),
  ];
}
