import type { Provider } from "../../provider/types";
import type { ReadTracker } from "../../tools/read_tracker";
import type { ToolRegistry } from "../../tools/registry";
import type { Workspace } from "../../tools/workspace";
import type { ContextFile } from "../context";
import { EXIT } from "../exit";
import type { Output } from "../output";
import type { SignalSource } from "../run";

export interface TerminalOutput {
  write(chunk: string): unknown;
  readonly columns?: number;
  readonly rows?: number;
}

export interface InteractiveInput {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
  setEncoding?(encoding: BufferEncoding): unknown;
  on(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  off(event: "data", listener: (chunk: string | Buffer) => void): unknown;
}

export interface InteractiveOptions {
  readonly workspace: Workspace;
  readonly reads: ReadTracker;
  readonly registry: ToolRegistry;
  readonly createProvider: (model: string) => Provider;
  readonly initialModel: string;
  readonly contextFile?: ContextFile;
  readonly date: string;
  readonly out: Output;
  readonly stdout: TerminalOutput;
  readonly stdin: InteractiveInput;
  readonly signals: SignalSource;
  readonly warnings?: readonly string[];
  readonly onResize?: (listener: () => void) => () => void;
}

export async function runInteractive(opts: InteractiveOptions): Promise<number> {
  opts.out.info('sift: interactive renderer not implemented yet; run sift -p "<prompt>"');
  return EXIT.usage;
}
