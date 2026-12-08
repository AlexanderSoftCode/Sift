import type { RunEnd, RunResult } from "../agent/events";
import { MAX_TURNS, runAgent } from "../agent/loop";
import { LocalExecutor } from "../exec/local";
import { OpenAICompatProvider } from "../provider/openai";
import type { Provider } from "../provider/types";
import { createTools } from "../tools/index";
import { ReadTracker } from "../tools/read_tracker";
import { createRegistry } from "../tools/registry";
import { RipgrepNotFoundError, resolveRipgrep } from "../tools/ripgrep";
import { Workspace } from "../tools/workspace";
import { type CommonOptions, HELP, parseCliArgs, UsageError } from "./args";
import { ConfigError, defaultConfigPath, loadConfig } from "./config";
import { buildContextMessage, localDate, loadContextFile } from "./context";
import { type CancelSignal, EXIT, exitCodeFor, SIGNAL_NUMBERS } from "./exit";
import { Output, type OutputStream, Renderer } from "./output";
import { SYSTEM_PROMPT } from "./prompt";
import type { InteractiveInput, InteractiveOptions } from "./tui/interactive";

export interface SignalSource {
  on(signal: CancelSignal, listener: () => void): unknown;
  off(signal: CancelSignal, listener: () => void): unknown;
}

export interface ProviderSettings {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
}

export interface CliOptions {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly stdout: OutputStream;
  readonly stderr: OutputStream;
  readonly stdin?: InteractiveInput;
  readonly stdinIsTTY: boolean;
  readonly signals: SignalSource;
  /** Called on a second signal, to stop at once */
  readonly exit: (code: number) => void;
  readonly now?: () => Date;
  readonly createProvider?: (settings: ProviderSettings) => Provider;
  readonly rgPath?: () => string;
  readonly runInteractive?: (opts: InteractiveOptions) => Promise<number>;
}

export async function runCli(opts: CliOptions): Promise<number> {
  const out = new Output(opts.stdout, opts.stderr);

  let args: ReturnType<typeof parseCliArgs>;
  try {
    args = parseCliArgs(opts.argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    out.info(`sift: ${err.message}\nRun sift --help for usage.`);
    return EXIT.usage;
  }
  if (args.kind === "help") {
    return (await out.reply(HELP.trimEnd())) ? EXIT.error : EXIT.ok;
  }
  if (args.kind === "interactive") {
    if (!opts.stdinIsTTY) {
      out.info(`sift: no prompt given\n\n${HELP.trimEnd()}`);
      return EXIT.usage;
    }
    const configPath = args.config ?? defaultConfigPath(opts.env);
    let common: Awaited<ReturnType<typeof prepareCommon>>;
    try {
      common = await prepareCommon(args, configPath, opts, out, false);
    } catch (err) {
      if (err instanceof ConfigError || err instanceof RipgrepNotFoundError) {
        out.info(`sift: ${err.message}`);
        return EXIT.usage;
      }
      throw err;
    }
    const launch = opts.runInteractive ?? (await import("./tui/interactive")).runInteractive;
    const resizeTarget = opts.stdout as {
      on?: (event: string, fn: () => void) => unknown;
      off?: (event: string, fn: () => void) => unknown;
    };
    return await launch({
      workspace: common.ws,
      reads: new ReadTracker(),
      registry: common.registry,
      createProvider: common.createProvider,
      initialModel: common.initialModel,
      ...(common.contextFile ? { contextFile: common.contextFile } : {}),
      date: common.date,
      out,
      stdout: opts.stdout,
      stdin: opts.stdin ?? process.stdin,
      signals: opts.signals,
      warnings: common.warnings,
      ...(resizeTarget.on && resizeTarget.off
        ? {
            onResize(listener: () => void) {
              resizeTarget.on?.("resize", listener);
              return () => resizeTarget.off?.("resize", listener);
            },
          }
        : {}),
    });
  }

  const controller = new AbortController();
  let received: CancelSignal | undefined;
  const listeners = (Object.keys(SIGNAL_NUMBERS) as CancelSignal[]).map((signal) => {
    const listener = () => {
      if (received) {
        opts.exit(128 + SIGNAL_NUMBERS[received]);
        return;
      }
      received = signal;
      out.info("sift: cancelling…");
      controller.abort();
    };
    opts.signals.on(signal, listener);
    return { signal, listener };
  });

  try {
    const configPath = args.config ?? defaultConfigPath(opts.env);
    let common: Awaited<ReturnType<typeof prepareCommon>>;
    try {
      common = await prepareCommon(args, configPath, opts, out, true);
    } catch (err) {
      if (err instanceof ConfigError || err instanceof RipgrepNotFoundError) {
        out.info(`sift: ${err.message}`);
        return EXIT.usage;
      }
      throw err;
    }

    const renderer = new Renderer(out);
    let result: RunResult;
    try {
      result = await runAgent({
        provider: common.createProvider(common.initialModel),
        registry: common.registry,
        ctx: { ws: common.ws, reads: new ReadTracker() },
        messages: [
          { role: "system" as const, content: SYSTEM_PROMPT },
          {
            role: "user" as const,
            content: buildContextMessage(
              common.contextFile,
              {
                os: `${process.platform} ${process.arch}`,
                workspace: common.ws.root,
                date: common.date,
                mode: "one-shot",
              },
              args.prompt,
            ),
          },
        ],
        emit: renderer.emit,
        signal: controller.signal,
      });
    } catch (err) {
      out.info(`sift: internal error: ${errorMessage(err)}`);
      return received ? 128 + SIGNAL_NUMBERS[received] : EXIT.error;
    }

    let code = exitCodeFor(result, received);
    const endLine = describeEnd(result);
    if (endLine) out.info(endLine);
    if (result.kind !== "cancelled" && renderer.reply?.trim()) {
      const writeError = await out.reply(renderer.reply);
      if (writeError) {
        out.info(`sift: error: could not write the reply: ${errorCode(writeError)}`);
        if (code === EXIT.ok) code = EXIT.error;
      }
    }
    return code;
  } finally {
    for (const { signal, listener } of listeners) opts.signals.off(signal, listener);
  }
}

async function prepareCommon(
  args: CommonOptions,
  configPath: string,
  opts: CliOptions,
  out: Output,
  logWarnings: boolean,
) {
  const { config, warnings: configWarnings } = await loadConfig(configPath);
  const warnings = [...configWarnings];
  if (logWarnings) {
    for (const warning of configWarnings) out.info(`sift: warning: ${warning}`);
  }

  const apiKey = opts.env[config.apiKeyEnv]?.trim() ?? "";
  if (apiKey === "") {
    throw new ConfigError(
      `${config.apiKeyEnv} is not set; it should hold the API key (apiKeyEnv in ${configPath})`,
    );
  }
  out.redact(apiKey);

  const rgPath = (opts.rgPath ?? resolveRipgrep)();
  const ws = new Workspace(opts.cwd);
  const contextFile =
    args.noContextFile || !config.contextFile
      ? undefined
      : await loadContextFile(ws, (message) => {
          warnings.push(message);
          if (logWarnings) out.info(`sift: warning: ${message}`);
        });
  const date = args.date ?? localDate((opts.now ?? (() => new Date()))());
  const initialModel = args.model ?? config.model;

  const createProvider = (model: string): Provider => {
    const settings: ProviderSettings = { baseUrl: config.baseUrl, model, apiKey };
    return opts.createProvider
      ? opts.createProvider(settings)
      : new OpenAICompatProvider({
          baseUrl: settings.baseUrl,
          model: settings.model,
          getApiKey: () => apiKey,
        });
  };

  const registry = createRegistry(
    createTools({
      rgPath,
      executor: new LocalExecutor(),
      credentialEnvNames: [config.apiKeyEnv],
    }),
  );

  return { ws, contextFile, date, initialModel, createProvider, registry, warnings };
}

function describeEnd(end: RunEnd): string | undefined {
  switch (end.kind) {
    case "done":
      return undefined;
    case "cancelled":
      return "sift: cancelled";
    case "turn_limit":
      return `sift: stopped: turn limit reached (${MAX_TURNS} turns)`;
    case "output_limit":
      return "sift: stopped: the reply reached the model's output token limit";
    case "context_limit":
      return "sift: stopped: the conversation outgrew the model's context window";
    case "error":
      switch (end.reason) {
        case "provider":
          return `sift: error: provider: ${errorMessage(end.cause)}`;
        case "empty_reply":
          return "sift: error: the model sent an empty reply";
        case "tool_crash":
          return `sift: error: a tool crashed: ${errorMessage(end.cause)}`;
        case "content_filter":
          return "sift: error: the provider's content filter stopped the reply";
      }
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorCode(err: Error): string {
  return (err as NodeJS.ErrnoException).code ?? err.message;
}
