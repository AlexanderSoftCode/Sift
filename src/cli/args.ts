import { parseArgs } from "node:util";
import { API_EXAMPLE } from "./config";

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export class UsageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UsageError";
  }
}

export interface CommonOptions {
  readonly model?: string;
  readonly config?: string;
  readonly noContextFile: boolean;
  readonly date?: string;
}

export type CliArgs =
  | { readonly kind: "help" }
  | { readonly kind: "login" }
  | { readonly kind: "logout" }
  | ({ readonly kind: "interactive" } & CommonOptions)
  | ({ readonly kind: "run"; readonly prompt: string } & CommonOptions);

export const HELP = `Usage: sift [options]
       sift -p "<prompt>" [options]
       sift login | sift logout

Without -p in a terminal, starts an interactive session in the current directory.
With -p, runs one task: the final reply goes to stdout; progress, warnings and
errors go to stderr.

Commands:
  login                     Sign in with ChatGPT without changing your configured provider
  logout                    Sign out of ChatGPT and revoke the sign-in

Options:
  -p, --prompt <text>       Run a single task non-interactively
  -m, --model <name>        Override the model within the selected provider
      --config <path>       Config file to read (default: $XDG_CONFIG_HOME/sift/config.json,
                            or ~/.config/sift/config.json)
      --no-context-file     Don't send the workspace's AGENTS.md or CLAUDE.md to the model
      --date <YYYY-MM-DD>   Date shown to the model (default: today)
  -h, --help                Show this help

Config file (JSON):
  ${API_EXAMPLE}
  The API key is read from the environment variable named by apiKeyEnv.
  Optional: "contextFile": false, the same as --no-context-file.
  Optional: "maxTurns", the most model calls one run may make (default: 200,
  maximum: 1000).
  Optional: "maxRunTokens", the most input and output tokens one run may use before it
  stops (default: 30000000, maximum: 100000000). The last model call can go over it.
  To use your ChatGPT plan instead of an API key, run sift login and set:
  { "provider": "chatgpt", "model": "<model>" }

Exit codes:
  0  done                    3  turn limit reached
  1  error                   4  output token limit reached
  2  usage or config error   5  context window exceeded
  6  task completed but event logging failed
  7  run token limit reached
  130, 143, 129  interrupted by SIGINT, SIGTERM or SIGHUP
`;

export function parseCliArgs(argv: readonly string[]): CliArgs {
  const [first, ...rest] = argv;
  if (first === "login" || first === "logout") {
    if (rest.length > 0) throw new UsageError(`sift ${first} takes no arguments`);
    return { kind: first };
  }
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        prompt: { type: "string", short: "p" },
        model: { type: "string", short: "m" },
        config: { type: "string" },
        "no-context-file": { type: "boolean" },
        date: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    throw new UsageError((err as Error).message, { cause: err });
  }

  if (values.help) return { kind: "help" };

  const model = values.model as string | undefined;
  if (model?.trim() === "") throw new UsageError("--model is empty");
  const config = values.config as string | undefined;
  if (config !== undefined && config === "") throw new UsageError("--config is empty");
  const date = values.date as string | undefined;
  if (date !== undefined && !isValidDate(date)) {
    throw new UsageError(`--date must be a calendar date as YYYY-MM-DD, got ${date}`);
  }

  const common: CommonOptions = {
    noContextFile: values["no-context-file"] === true,
    ...(model !== undefined ? { model } : {}),
    ...(config !== undefined ? { config } : {}),
    ...(date !== undefined ? { date } : {}),
  };

  const prompt = values.prompt as string | undefined;
  if (prompt === undefined) return { kind: "interactive", ...common };
  if (prompt.trim() === "") throw new UsageError("the prompt given to -p is empty");

  return { kind: "run", prompt, ...common };
}

function isValidDate(text: string): boolean {
  const match = DATE.exec(text);
  if (!match) return false;
  const [, y, m, d] = match.map(Number) as [number, number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}
