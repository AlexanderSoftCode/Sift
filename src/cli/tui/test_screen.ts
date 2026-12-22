import { Terminal } from "@xterm/headless";
import type { TerminalOutput } from "./interactive";

export interface StyledCell {
  readonly char: string;
  /** Colors and attributes as text, "" for an unstyled cell. */
  readonly style: string;
}

export class TestScreen implements TerminalOutput {
  private readonly term: Terminal;
  private pending: Promise<void> = Promise.resolve();
  private _columns: number;
  private _rows: number;

  constructor(columns = 60, rows = 12) {
    this._columns = columns;
    this._rows = rows;
    // A real tty keeps ONLCR in raw mode, so "\n" also returns the cursor to column 0.
    this.term = new Terminal({ cols: columns, rows, convertEol: true, allowProposedApi: true });
  }

  get columns(): number {
    return this._columns;
  }

  get rows(): number {
    return this._rows;
  }

  write(chunk: string): boolean {
    this.pending = this.pending.then(
      () => new Promise<void>((resolve) => this.term.write(chunk, resolve)),
    );
    return true;
  }

  /** Simulate a terminal resize, updating dimensions immediately and reflowing the buffer in order. */
  resize(columns: number, rows: number): void {
    this._columns = columns;
    this._rows = rows;
    this.pending = this.pending.then(() => {
      this.term.resize(columns, rows);
    });
  }

  /** The rows currently on screen, right-trimmed; blank rows are "". */
  async visible(): Promise<string[]> {
    await this.pending;
    const buf = this.term.buffer.active;
    return Array.from(
      { length: this._rows },
      (_, i) => buf.getLine(buf.viewportY + i)?.translateToString(true) ?? "",
    );
  }

  /** Scrollback followed by the visible rows, read at one instant so a redraw can't land between them. */
  async lines(): Promise<string[]> {
    await this.pending;
    const buf = this.term.buffer.active;
    return Array.from(
      { length: buf.baseY + this.term.rows },
      (_, i) => buf.getLine(i)?.translateToString(true) ?? "",
    );
  }

  /** Every cell of scrollback and screen, blank ones included, so stray backgrounds show up. */
  async cells(): Promise<StyledCell[][]> {
    await this.pending;
    const buf = this.term.buffer.active;
    return Array.from({ length: buf.baseY + this.term.rows }, (_, y) =>
      Array.from({ length: this.term.cols }, (_, x) => {
        const cell = buf.getLine(y)?.getCell(x);
        if (!cell) return { char: " ", style: "" };
        const style = [
          cell.isBgDefault() ? "" : `bg:${cell.getBgColor()}`,
          cell.isFgDefault() ? "" : `fg:${cell.getFgColor()}`,
          cell.isBold() ? "bold" : "",
          cell.isItalic() ? "italic" : "",
          cell.isUnderline() ? "underline" : "",
          cell.isStrikethrough() ? "strikethrough" : "",
        ];
        return { char: cell.getChars() || " ", style: style.filter(Boolean).join(" ") };
      }),
    );
  }

  /** Every line that has scrolled off the top, oldest first. */
  async scrollback(): Promise<string[]> {
    await this.pending;
    const buf = this.term.buffer.active;
    return Array.from(
      { length: buf.baseY },
      (_, i) => buf.getLine(i)?.translateToString(true) ?? "",
    );
  }
}
