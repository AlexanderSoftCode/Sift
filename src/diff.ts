export interface DiffLine {
  readonly kind: "context" | "add" | "remove";
  readonly oldLine?: number;
  readonly newLine?: number;
  readonly text: string;
}

/** Upper bound on LCS DP cells before falling back to a whole-block replacement diff. */
const MAX_LCS_CELLS = 250_000;

export function diffLines(oldLines: readonly string[], newLines: readonly string[]): DiffLine[] {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);

  const ops: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: "context", oldLine: i + 1, newLine: i + 1, text: oldLines[i] as string });
  }

  for (const op of diffMiddle(oldMid, newMid, prefix + 1, prefix + 1)) ops.push(op);

  const oldSuffixStart = oldLines.length - suffix;
  const newSuffixStart = newLines.length - suffix;
  for (let i = 0; i < suffix; i++) {
    ops.push({
      kind: "context",
      oldLine: oldSuffixStart + i + 1,
      newLine: newSuffixStart + i + 1,
      text: oldLines[oldSuffixStart + i] as string,
    });
  }

  return ops;
}

function diffMiddle(
  a: readonly string[],
  b: readonly string[],
  oldBase: number,
  newBase: number,
): DiffLine[] {
  const m = a.length;
  const n = b.length;

  if (m === 0) {
    return b.map((text, j) => ({ kind: "add", newLine: newBase + j, text }));
  }
  if (n === 0) {
    return a.map((text, i) => ({ kind: "remove", oldLine: oldBase + i, text }));
  }

  if (m * n > MAX_LCS_CELLS) {
    const out: DiffLine[] = [];
    for (let i = 0; i < m; i++) {
      out.push({ kind: "remove", oldLine: oldBase + i, text: a[i] as string });
    }
    for (let j = 0; j < n; j++) {
      out.push({ kind: "add", newLine: newBase + j, text: b[j] as string });
    }
    return out;
  }

  // Bottom-up LCS length table: dp[i * cols + j] = LCS(a[i..], b[j..]).
  const cols = n + 1;
  const dp = new Uint32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i--) {
    const row = i * cols;
    const nextRow = (i + 1) * cols;
    const ai = a[i];
    for (let j = n - 1; j >= 0; j--) {
      if (ai === b[j]) {
        dp[row + j] = (dp[nextRow + j + 1] as number) + 1;
      } else {
        const down = dp[nextRow + j] as number;
        const right = dp[row + j + 1] as number;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({
        kind: "context",
        oldLine: oldBase + i,
        newLine: newBase + j,
        text: a[i] as string,
      });
      i++;
      j++;
    } else if ((dp[(i + 1) * cols + j] as number) >= (dp[i * cols + j + 1] as number)) {
      out.push({ kind: "remove", oldLine: oldBase + i, text: a[i] as string });
      i++;
    } else {
      out.push({ kind: "add", newLine: newBase + j, text: b[j] as string });
      j++;
    }
  }
  while (i < m) {
    out.push({ kind: "remove", oldLine: oldBase + i, text: a[i] as string });
    i++;
  }
  while (j < n) {
    out.push({ kind: "add", newLine: newBase + j, text: b[j] as string });
    j++;
  }
  return out;
}
