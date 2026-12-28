import type { RunEnd, RunResult } from "../agent/events";
import { runAgent } from "../agent/loop";
import { AuthClient } from "../auth/client";
import { AuthError } from "../auth/errors";
import { login, logout } from "../auth/oauth";
import { defaultAuthDir } from "../auth/store";
import { LocalExecutor } from "../exec/local";
import type { Provider } from "../provider/types";
import { createTools } from "../tools/index";
import { ReadTracker } from "../tools/read_tracker";
import { createRegistry } from "../tools/registry";
import { RipgrepNotFoundError, resolveRipgrep } from "../tools/ripgrep";
import { Workspace } from "../tools/workspace";
import { runsDir } from "../trace/paths";
import { createRecorder } from "../trace/recorder";
import { type CommonOptions, HELP, parseCliArgs, UsageError } from "./args";
import { type Config, ConfigError, defaultConfigPath, loadConfig } from "./config";
import { buildContextMessage, loadContextFile, localDate } from "./context";
import { Defaults } from "./defaults";
import { type CancelSignal, EXIT, exitCodeFor, SIGNAL_NUMBERS, type SignalSource } from "./exit";
import { Output, type OutputStream, Renderer } from "./output";
import { SYSTEM_PROMPT } from "./prompt";
import { ProviderSet, type ProviderSettings, WINDOWS_CHATGPT_UNAVAILABLE } from "./providers";
import { Session } from "./session";
import type { InteractiveInput, InteractiveOptions } from "./tui/interactive";

export { CHATGPT_BASE_URL, PLAN_NOTICE, type ProviderSettings } from "./providers";

export interface AuthHooks {
  readonly client?: AuthClient;
  readonly openBrowser?: (url: string) => void | Promise<void>;
  readonly port?: number;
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
  readonly auth?: AuthHooks;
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
  if (args.kind === "login" || args.kind === "logout") {
    return runAuthCommand(args.kind, opts, out);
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
    try {
      return await launch({
        source: common.providers,
        defaults: common.defaults,
        session: new Session({
          recorder: common.recorder,
          workspace: common.ws,
          registry: common.registry,
          providers: common.providers,
          initial: common.initial,
          ...(common.contextFile ? { contextFile: common.contextFile } : {}),
          date: common.date,
          ...common.limits,
        }),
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
    } finally {
      common.recorder.close();
    }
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
      const messages = [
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
      ];
      common.recorder.start(messages, common.initial);
      result = await runAgent({
        provider: common.providers.create(common.initial),
        registry: common.registry,
        ctx: { ws: common.ws, reads: new ReadTracker() },
        messages,
        emit(event) {
          common.recorder.record(event);
          renderer.emit(event);
        },
        signal: controller.signal,
        ...common.limits,
      });
    } catch (err) {
      out.info(`sift: internal error: ${errorMessage(err)}`);
      return received ? 128 + SIGNAL_NUMBERS[received] : EXIT.error;
    } finally {
      common.recorder.close();
    }

    let code = exitCodeFor(result, received);
    const endLine = describeEnd(result, common.limits);
    if (endLine) out.info(endLine);
    if (result.kind !== "cancelled" && renderer.reply?.trim()) {
      const writeError = await out.reply(renderer.reply);
      if (writeError) {
        out.info(`sift: error: could not write the reply: ${errorCode(writeError)}`);
        if (code === EXIT.ok) code = EXIT.error;
      }
    }
    return code === EXIT.ok && common.recorder.failed ? EXIT.logWrite : code;
  } finally {
    for (const { signal, listener } of listeners) opts.signals.off(signal, listener);
  }
}

async function prepareCommon(
  args: CommonOptions,
  configPath: string,
  opts: CliOptions,
  out: Output,
  oneShot: boolean,
) {
  const { config, warnings: configWarnings } = await loadConfig(configPath);
  const ws = new Workspace(opts.cwd);
  const providers = new ProviderSet(config, {
    configPath,
    env: opts.env,
    root: ws.root,
    out,
    client: opts.auth?.client,
    createProvider: opts.createProvider,
  });
  const warnings = [...configWarnings];
  const fallback = { provider: config.provider, model: config.model };
  const defaults = oneShot ? undefined : new Defaults(configPath, fallback);
  await defaults?.load(warnings);
  const selected = defaults?.model ?? fallback;
  const initial = {
    provider: selected.provider,
    model: args.model ?? selected.model,
    effort: undefined as string | undefined,
  };
  const saved = defaults?.effort(initial);
  if (saved) {
    const levels = providers.metadata(initial.provider, initial.model).efforts;
    if (levels && !levels.includes(saved))
      warnings.push(`Ignoring unsupported saved effort ${saved} for ${initial.model}`);
    else initial.effort = saved;
  }
  if (oneShot) {
    for (const warning of configWarnings) out.info(`sift: warning: ${warning}`);
  }

  const rgPath = (opts.rgPath ?? resolveRipgrep)();
  let notice: string | undefined;
  try {
    notice = await providers.activate(initial.provider);
  } catch (err) {
    if (err instanceof ConfigError && defaults?.hasSavedModel) {
      throw new ConfigError(`${err.message} (saved in ${defaults.file})`, { cause: err });
    }
    throw err;
  }
  if (notice) {
    if (oneShot) out.info(`sift: ${notice}`);
    else warnings.push(notice);
  }

  const contextFile =
    args.noContextFile || !config.contextFile
      ? undefined
      : await loadContextFile(ws, (message) => {
          warnings.push(message);
          if (oneShot) out.info(`sift: warning: ${message}`);
        });
  const date = args.date ?? localDate((opts.now ?? (() => new Date()))());
  const registry = createRegistry(
    createTools({
      rgPath,
      executor: new LocalExecutor(),
      credentialEnvNames: providers.credentialEnvNames,
    }),
  );

  const recorder = createRecorder({
    dir: runsDir(opts.env),
    tools: registry.definitions,
    now: opts.now,
    scrub: (text) => out.scrubLog(text),
    warn: (message) => out.warn(message),
  });
  const limits = { maxTurns: config.maxTurns, maxRunTokens: config.maxRunTokens };
  return {
    ws,
    contextFile,
    date,
    initial,
    providers,
    registry,
    warnings,
    defaults,
    recorder,
    limits,
  };
}

async function reportLoginProvider(file: string, out: Output): Promise<void> {
  try {
    const { config } = await loadConfig(file);
    if (config.provider === "chatgpt") {
      out.info("sift: your default config uses your ChatGPT plan");
      return;
    }
    out.info("sift: your default config still uses an API key. API charges may apply.");
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    // A missing or invalid config doesn't invalidate the new sign-in.
  }
  out.info(
    `To use your ChatGPT plan, set these fields in ${file}:\n  { "provider": "chatgpt", "model": "<model>" }`,
  );
}

async function runAuthCommand(
  kind: "login" | "logout",
  opts: CliOptions,
  out: Output,
): Promise<number> {
  if (process.platform === "win32") {
    out.info(`sift: ${WINDOWS_CHATGPT_UNAVAILABLE}`);
    return EXIT.error;
  }
  const controller = new AbortController();
  const listeners = (Object.keys(SIGNAL_NUMBERS) as CancelSignal[]).map((signal) => {
    const listener = () => controller.abort(new AuthError("cancelled"));
    opts.signals.on(signal, listener);
    return { signal, listener };
  });
  const dir = defaultAuthDir(opts.env);
  const client = opts.auth?.client ?? new AuthClient();
  try {
    if (kind === "login") {
      const result = await login({
        dir,
        client,
        print: (line) => out.info(line),
        signal: controller.signal,
        ...(opts.auth?.openBrowser ? { openBrowser: opts.auth.openBrowser } : {}),
        ...(opts.auth?.port !== undefined ? { port: opts.auth.port } : {}),
      });
      const who = result.email ? ` as ${result.email}` : "";
      if (!result.planUsage) {
        out.info(
          `sift: signed in${who}, but ChatGPT plan usage was not granted; run sift login again and allow it`,
        );
        return EXIT.error;
      }
      out.info(`sift: signed in to ChatGPT${who}`);
      await reportLoginProvider(defaultConfigPath(opts.env), out);
      return EXIT.ok;
    }
    const result = await logout({ dir, client, signal: controller.signal });
    if (!result.wasSignedIn) out.info("sift: not signed in to ChatGPT");
    else if (result.revoked) out.info("sift: signed out of ChatGPT");
    else {
      out.info(
        "sift: signed out locally, but revoking the sign-in could not be confirmed; disconnect Sift in ChatGPT Settings",
      );
    }
    return EXIT.ok;
  } catch (err) {
    if (!(err instanceof AuthError)) throw err;
    out.info(`sift: ${err.message}`);
    return EXIT.error;
  } finally {
    for (const { signal, listener } of listeners) opts.signals.off(signal, listener);
  }
}

function describeEnd(
  end: RunEnd,
  limits: Pick<Config, "maxTurns" | "maxRunTokens">,
): string | undefined {
  switch (end.kind) {
    case "done":
      return undefined;
    case "cancelled":
      return "sift: cancelled";
    case "turn_limit":
      return `sift: stopped: turn limit reached (${limits.maxTurns} turns)`;
    case "token_limit":
      return `sift: stopped: run token limit reached (${limits.maxRunTokens.toLocaleString("en-US")} tokens)`;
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
