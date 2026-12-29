import { createHash } from "node:crypto";
import { exactLines } from "./changes";
import type { LoggedChange, LogRecord } from "./schema";

type ReplayOutcome =
  | { readonly outcome: "applied" }
  | { readonly outcome: "mismatch"; readonly expected?: string; readonly actual?: string }
  | { readonly outcome: "redacted" }
  /** The hashes line up, but an earlier change left the contents unknown. */
  | { readonly outcome: "unverified" }
  | { readonly outcome: "corrupt" };

type ReplayedChange = ReplayOutcome & { readonly seq: number; readonly path: string };

interface Replay {
  readonly changes: readonly ReplayedChange[];
  /** Can hold stale contents if a shell command changed a file whose path is redacted. */
  readonly files: ReadonlyMap<string, Uint8Array>;
}

// Rolled-back prompts count too: rollback restores the history, not the files.
export function replayChanges(
  records: readonly LogRecord[],
  startingFiles: ReadonlyMap<string, Uint8Array>,
): Replay {
  const files = new Map(startingFiles);
  const hashes = new Map([...startingFiles].map(([path, bytes]) => [path, sha256(bytes)]));
  const changes: ReplayedChange[] = [];

  for (const { type, seq, data } of records) {
    if (type !== "tool_end" || !data.change) continue;
    const { path, beforeHash, afterHash, redacted } = data.change;
    if (redacted?.includes("path")) {
      // The path is hidden, so any file with the old contents may be the changed one.
      for (const [name, hash] of hashes) if (hash === beforeHash) files.delete(name);
      changes.push({ seq, path, outcome: "redacted" });
      continue;
    }

    const expected = hashes.get(path);
    const chained = expected === beforeHash;
    const base =
      beforeHash === undefined ? new Uint8Array() : chained ? files.get(path) : undefined;
    const { outcome, bytes } = applyChange(data.change, base);
    changes.push({
      seq,
      path,
      ...(chained ? { outcome } : { outcome: "mismatch", expected, actual: beforeHash }),
    });
    hashes.set(path, afterHash);
    if (bytes) files.set(path, bytes);
    else files.delete(path);
  }
  return { changes, files };
}

function applyChange(
  { diff, afterHash, redacted }: LoggedChange,
  base: Uint8Array | undefined,
): { outcome: "applied" | "redacted" | "unverified" | "corrupt"; bytes?: Uint8Array } {
  if (redacted?.includes("diff")) return { outcome: "redacted" };
  if (!base) return { outcome: "unverified" };
  const text = applyHunks(new TextDecoder("utf-8", { ignoreBOM: true }).decode(base), diff);
  if (text === undefined) return { outcome: "corrupt" };
  const bytes = new TextEncoder().encode(text);
  return sha256(bytes) === afterHash ? { outcome: "applied", bytes } : { outcome: "corrupt" };
}

function applyHunks(text: string, diff: LoggedChange["diff"]): string | undefined {
  const lines = exactLines(text);
  const out: string[] = [];
  let next = 0;
  for (const { start, removed, added } of diff) {
    if (start < next || start > lines.length) return undefined;
    const end = start + exactLines(removed).length;
    if (lines.slice(start, end).join("") !== removed) return undefined;
    out.push(lines.slice(next, start).join(""), added);
    next = end;
  }
  return out.join("") + lines.slice(next).join("");
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
