import { diffLines, type DiffLine } from "../diff";

export interface DiffHunk {
  readonly oldStart: number;
  readonly newStart: number;
  readonly lines: readonly DiffLine[];
}

export interface FileDiff {
  readonly hunks: readonly DiffHunk[];
  readonly added: number;
  readonly removed: number;
}

export function computeDiff(before: string, after: string, contextLines = 3): FileDiff {
  const ops = diffLines(splitLines(before), splitLines(after));
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.kind === "add") added++;
    else if (op.kind === "remove") removed++;
  }
  const hunks = groupHunks(ops, Math.max(0, contextLines));
  return { hunks, added, removed };
}

function splitLines(text: string): string[] {
  const lf = text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  if (lf === "") return [];
  const lines = lf.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

function groupHunks(ops: readonly DiffLine[], contextLines: number): DiffHunk[] {
  const ranges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]?.kind === "context") continue;
    const start = Math.max(0, i - contextLines);
    const end = Math.min(ops.length, i + contextLines + 1);
    const prev = ranges.at(-1);
    if (prev && start <= prev.end) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  return ranges.map(({ start, end }) => {
    const lines = ops.slice(start, end);
    const firstOld = lines.find((l) => l.oldLine !== undefined)?.oldLine ?? 1;
    const firstNew = lines.find((l) => l.newLine !== undefined)?.newLine ?? 1;
    return { oldStart: firstOld, newStart: firstNew, lines };
  });
}
