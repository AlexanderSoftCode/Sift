import type { AgentEvent } from "../agent/events";

const KEY_ARG: Readonly<Record<string, string>> = {
  bash: "command",
  read_file: "path",
  edit_file: "path",
  write_file: "path",
  glob: "pattern",
  grep: "pattern",
};
const MAX_ARG_CHARS = 120;
const MIN_REDACTED_CHARS = 8;

export interface OutputStream {
  write(chunk: string, callback?: (err?: Error | null) => void): boolean;
  on(event: "error", listener: (err: Error) => void): unknown;
}

export class Output {
  private redactions: string[] = [];
  private readonly logRedactions: string[] = [];
  onWarning?: (message: string) => void;

  constructor(
    private readonly stdout: OutputStream,
    private readonly stderr: OutputStream,
  ) {
    // reply handles write errors via its callback. Progress output is best effort.
    stdout.on("error", () => undefined);
    stderr.on("error", () => undefined);
  }

  redact(secret: string): void {
    if (secret.length >= MIN_REDACTED_CHARS && !this.redactions.includes(secret)) {
      this.redactions.push(secret);
      this.logRedactions.push(secret);
      const escaped = JSON.stringify(secret).slice(1, -1);
      if (escaped !== secret) this.logRedactions.push(escaped);
      this.logRedactions.sort((a, b) => b.length - a.length);
      this.redactions.sort((a, b) => b.length - a.length);
    }
  }

  scrubLog(text: string): string {
    for (const secret of this.logRedactions) text = text.replaceAll(secret, "[redacted]");
    return text;
  }

  warn(message: string) {
    if (this.onWarning) this.onWarning(message);
    else this.info(`sift: warning: ${message}`);
  }

  get redactionOverlap() {
    return Math.max(0, (this.redactions[0]?.length ?? 1) - 1);
  }

  scrub(text: string): string {
    return this.redactions.reduce((acc, secret) => acc.split(secret).join("[redacted]"), text);
  }

  /** Never throws: a broken stderr only loses progress lines */
  info(line: string): void {
    try {
      this.stderr.write(`${this.scrub(line)}\n`);
    } catch {
      // A closed progress stream must not interrupt the final reply.
    }
  }

  /** Resolves to the write error, or undefined when written or when the reader closed the pipe */
  reply(text: string): Promise<Error | undefined> {
    text = this.scrub(text);
    const chunk = text.endsWith("\n") ? text : `${text}\n`;
    return new Promise((resolve) => {
      const settle = (err?: Error | null) =>
        resolve(err && (err as NodeJS.ErrnoException).code !== "EPIPE" ? err : undefined);
      try {
        this.stdout.write(chunk, settle);
      } catch (err) {
        settle(err as Error);
      }
    });
  }
}

export class Renderer {
  private finalReply: string | undefined;

  constructor(private readonly out: Output) {}

  get reply(): string | undefined {
    return this.finalReply;
  }

  readonly emit = (event: AgentEvent): void => {
    switch (event.type) {
      case "agent_start":
      case "agent_end":
      case "turn_start":
      case "turn_end":
      case "text_delta":
      case "reasoning_delta":
        return;
      case "message_end": {
        const content = event.message.content ?? "";
        if (event.message.tool_calls?.length) {
          this.finalReply = undefined;
          if (content.trim() !== "") this.out.info(content.trimEnd());
        } else {
          this.finalReply = content;
        }
        return;
      }
      case "tool_start": {
        const arg = keyArg(event.name, event.args);
        this.out.info(arg === undefined ? `· ${event.name}` : `· ${event.name}: ${arg}`);
        return;
      }
      case "tool_end":
        if (event.error) {
          this.out.info(`  error: ${firstLine(event.content).replace(/^error: /, "")}`);
        }
        return;
    }
  };
}

export function keyArg(tool: string, args: string): string | undefined {
  const key = KEY_ARG[tool];
  if (!key) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return undefined;
  }
  const value = (parsed as Record<string, unknown> | null)?.[key];
  if (typeof value !== "string") return undefined;
  const lines = value.trim().split("\n");
  let shown = lines[0] ?? "";
  if (lines.length > 1) shown += " …";
  return shown.length > MAX_ARG_CHARS ? `${shown.slice(0, MAX_ARG_CHARS - 1)}…` : shown;
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? "";
}
