import type { KeyEvent } from "./editor";
import { sanitizeText } from "./markdown";
import { fitWidth } from "./screen";
import { ansi } from "./theme";

export interface Choice {
  id: string;
  label: string;
  group?: string;
  current?: boolean;
}
export interface Cursor {
  query: string;
  focus?: string;
}
export interface Picker<T extends Choice = Choice> {
  title: string;
  rows: readonly T[];
  notes: string[];
  filter: boolean;
  save: boolean;
}

const line = (s: string) => sanitizeText(s).replace(/[\r\n\t]/g, " ");
function index(cursor: Cursor, rows: readonly Choice[]) {
  const found = rows.findIndex((r) => r.id === cursor.focus);
  return found >= 0 ? found : 0;
}

export function reducePicker<T extends Choice>(
  cursor: Cursor,
  picker: Picker<T>,
  key: KeyEvent,
): Cursor | "cancel" | { choice: T; save: boolean } {
  const { rows } = picker;
  const i = index(cursor, rows);
  switch (key.kind) {
    case "escape":
    case "ctrl_c":
      return "cancel";
    case "enter":
    case "ctrl_s": {
      const choice = rows[i];
      return choice && (key.kind === "enter" || picker.save)
        ? { choice, save: key.kind === "ctrl_s" }
        : cursor;
    }
    case "up":
    case "down":
      return {
        ...cursor,
        focus: rows[(i + (key.kind === "up" ? -1 : 1) + rows.length) % rows.length]?.id,
      };
    case "backspace":
      return picker.filter && cursor.query
        ? { query: Array.from(cursor.query).slice(0, -1).join("") }
        : cursor;
    case "text":
    case "paste":
      return picker.filter ? { query: cursor.query + line(key.text) } : cursor;
    default:
      return cursor;
  }
}

export function renderPicker(cursor: Cursor, picker: Picker, cols: number) {
  const lines = [ansi.bold(line(picker.title))];
  if (picker.filter) lines.push(ansi.accent("❯ ") + line(cursor.query));
  const { rows } = picker;
  const i = index(cursor, rows);
  const first = Math.max(0, Math.min(i - 3, rows.length - 8));
  let group: string | undefined;
  for (const [offset, row] of rows.slice(first, first + 8).entries()) {
    if (row.group && row.group !== group) lines.push(ansi.bold(line(row.group)));
    else if (!row.group && group) lines.push("");
    group = row.group;
    const selected = first + offset === i;
    const label = (selected ? "→ " : "  ") + (row.current ? "✓ " : "  ") + line(row.label);
    lines.push(selected ? ansi.accentBold(label) : label);
  }
  for (const note of picker.notes) lines.push(ansi.yellow(line(note)));
  lines.push(ansi.muted(`Enter select · ${picker.save ? "Ctrl+S save default · " : ""}Esc cancel`));
  return lines.map((s) => fitWidth(`  ${s}`, cols));
}
