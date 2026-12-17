export interface TerminalOutput {
  write(chunk: string): unknown;
  readonly columns?: number;
  readonly rows?: number;
}

const SYNC_START = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const CLEAR_LINE = "\x1b[2K";
const CLEAR_BELOW = "\x1b[J";
const FULL_CLEAR = "\x1b[2J\x1b[3J\x1b[H";
const RESET = "\x1b[0m";
const OSC8_CLOSE = "\x1b]8;;\x07";

/**
 * Inline main-screen renderer: the frame is the whole transcript plus the live region, drawn
 * top-down so finished rows scroll into the terminal's own scrollback. Only rows from the first
 * changed one are repainted; a change above the viewport, a resize, or a shrink that would leave
 * blank rows under the footer repaints everything.
 */
export class MainScreen {
  private prevLines: string[] = [];
  private hardwareCursorRow = 0;
  private cols = 0;
  private rows = 0;
  private started = false;

  constructor(private readonly out: TerminalOutput) {}

  get columns(): number {
    return Math.max(1, this.out.columns ?? 80);
  }

  get height(): number {
    return Math.max(1, this.out.rows ?? 24);
  }

  render(lines: readonly string[], opts: { full?: boolean } = {}): void {
    const cols = this.columns;
    const rows = this.height;
    const next = toRows(lines, cols);
    if (next.length === 0) next.push("");

    if (!this.started) {
      this.started = true;
      this.cols = cols;
      this.rows = rows;
      // Scroll whatever is on screen into scrollback so the frame starts on row 0.
      this.paint(next, 0, `${HIDE_CURSOR}${"\n".repeat(rows - 1)}\x1b[H${CLEAR_BELOW}`);
      return;
    }

    if (opts.full || cols !== this.cols || rows !== this.rows) {
      this.fullRedraw(next, cols, rows);
      return;
    }

    const prev = this.prevLines;
    let first = 0;
    while (first < prev.length && first < next.length && prev[first] === next[first]) first++;
    if (first === prev.length && first === next.length) return;

    const viewportTop = Math.max(0, prev.length - rows);
    const leavesGap = next.length < prev.length && prev.length > rows;
    if (first < viewportTop || leavesGap) {
      this.fullRedraw(next, cols, rows);
      return;
    }
    this.paint(next, first);
  }

  /** Leave the frame in scrollback with a visible cursor on the row below it. */
  finish(lines: readonly string[]): void {
    if (!this.started) return;
    const cols = this.columns;
    const next = toRows(lines, cols);
    const prev = this.prevLines;
    let first = 0;
    while (first < prev.length && first < next.length && prev[first] === next[first]) first++;
    const viewportTop = Math.max(0, prev.length - this.height);
    if (cols !== this.cols || this.height !== this.rows || first < viewportTop) {
      this.fullRedraw(next, cols, this.height);
    } else {
      this.paint(next, first);
    }
    this.out.write(`\r\n${SHOW_CURSOR}`);
  }

  private fullRedraw(next: string[], cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    this.out.write(`${SYNC_START}${HIDE_CURSOR}${FULL_CLEAR}${next.join("\r\n")}${SYNC_END}`);
    this.prevLines = next;
    this.hardwareCursorRow = next.length - 1;
  }

  /** Repaint rows `first..` and park the cursor on the last row. */
  private paint(next: string[], first: number, prelude = ""): void {
    const prev = this.prevLines;
    let last = next.length - 1;
    if (next.length === prev.length) {
      while (last > first && prev[last] === next[last]) last--;
    }

    const cursor = this.hardwareCursorRow;
    let buf = `${SYNC_START}${prelude}`;
    if (prev.length === 0) buf += "\r";
    else if (first >= prev.length) buf += `${moveRows(cursor, prev.length - 1)}\r\n`;
    else buf += `${moveRows(cursor, first)}\r`;

    for (let i = first; i <= last; i++) {
      if (i > first) buf += "\r\n";
      buf += `${CLEAR_LINE}${next[i]}`;
    }
    if (next.length < prev.length) buf += `\r\n${CLEAR_BELOW}\x1b[1A`;
    buf += `${moveRows(last, next.length - 1)}${SYNC_END}`;

    this.out.write(buf);
    this.prevLines = next;
    this.hardwareCursorRow = next.length - 1;
  }
}

function toRows(lines: readonly string[], cols: number): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (line.includes("\n")) for (const part of line.split("\n")) out.push(fitWidth(part, cols));
    else out.push(fitWidth(line, cols));
  }
  return out;
}

function moveRows(from: number, to: number): string {
  if (to < from) return `\x1b[${from - to}A`;
  if (to > from) return `\x1b[${to - from}B`;
  return "";
}

/** Truncate a styled line to `cols` cells so the terminal never auto-wraps it. */
export function fitWidth(line: string, cols: number): string {
  if (Bun.stringWidth(line) <= cols) return line;
  let cut = Bun.sliceAnsi(line, 0, cols);
  // Bun includes a wide glyph that starts in the last cell.
  if (Bun.stringWidth(cut) > cols) cut = Bun.sliceAnsi(line, 0, Math.max(0, cols - 1));
  return `${cut}${RESET}${line.includes("\x1b]8;") ? OSC8_CLOSE : ""}`;
}
