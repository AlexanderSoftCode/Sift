import type { AgentEvent } from "../agent/events";
import { diffLines } from "../diff";
import { logPath } from "./paths";
import type { LoggedChange } from "./schema";

type FileChange = NonNullable<Extract<AgentEvent, { type: "tool_end" }>["change"]>;
type Hunk = LoggedChange["diff"][number];

// Returns unscrubbed text: the recorder scrubs every string when it writes the record.
export function logChange(change: FileChange, scrub: (value: string) => string): LoggedChange {
  const { kind, before, after, beforeHash, afterHash } = change;
  const path = logPath(change.path);
  const diff = diffHunks(before, after);
  const altered = (text: string) => scrub(text) !== text;
  const redacted: LoggedChange["redacted"] = [];
  if (altered(path)) redacted.push("path");
  if (diff.some((hunk) => altered(hunk.removed) || altered(hunk.added))) redacted.push("diff");
  return {
    path,
    kind,
    beforeHash,
    afterHash,
    diff,
    redacted: redacted.length > 0 ? redacted : undefined,
  };
}

export function exactLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function diffHunks(before: string, after: string): Hunk[] {
  const hunks: Hunk[] = [];
  let current: Hunk | undefined;
  let oldLine = 0;
  for (const { kind, text } of diffLines(exactLines(before), exactLines(after))) {
    if (kind === "context") {
      current = undefined;
      oldLine++;
      continue;
    }
    if (!current) {
      current = { start: oldLine, removed: "", added: "" };
      hunks.push(current);
    }
    if (kind === "remove") {
      current.removed += text;
      oldLine++;
    } else {
      current.added += text;
    }
  }
  return hunks;
}
