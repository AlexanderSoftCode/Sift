import path from "node:path";
import { ansi, fileLink, osc8Link, stripControl } from "./theme";

const LEFT_PADDING = 2;
const RIGHT_PADDING = 2;
const LEFT_PAD = " ".repeat(LEFT_PADDING);
const MIN_WIDTH = 20;
const MIN_COLUMN = 3;
const TOKEN_OPEN = "\uE000";
const TOKEN_CLOSE = "\uE001";
const TOKEN = /\uE000(\d+)\uE001/g;

export interface MarkdownOptions {
  readonly workspaceRoot: string;
  readonly cols: number;
}

type Style = (s: string) => string;
type Align = "left" | "center" | "right";

interface Flow {
  readonly kind: "flow";
  readonly text: string;
  readonly first: string;
  readonly rest: string;
  readonly style?: Style;
  readonly code?: boolean;
}
interface Line {
  readonly kind: "line";
  readonly text: string;
}
interface Blank {
  readonly kind: "blank";
}
interface Cell {
  readonly text: string;
  readonly align?: Align;
}
interface Row {
  readonly cells: readonly Cell[];
  readonly header: boolean;
}
interface Table {
  readonly kind: "table";
  readonly rows: readonly Row[];
  readonly prefix: string;
}
type Entry = Flow | Line | Blank | Table;

interface Block {
  readonly entries: readonly Entry[];
  readonly list?: boolean;
  readonly cell?: Cell;
  readonly rows?: readonly Row[];
}

/**
 * Render markdown to ANSI-styled lines. Blocks are laid out after parsing, so nested lists,
 * quotes and code wrap at their real indentation inside symmetric left/right padding.
 */
export function renderMarkdown(md: string, opts: MarkdownOptions): string {
  const width = Math.max(MIN_WIDTH, opts.cols - LEFT_PADDING - RIGHT_PADDING);
  const blocks: Block[] = [];
  const token = (block: Block) => `${TOKEN_OPEN}${blocks.push(block) - 1}${TOKEN_CLOSE}`;
  const parse = (children: string) => parseBlocks(children, blocks);

  const rendered = Bun.markdown.render(sanitizeText(md), {
    heading(children, { level }) {
      const prefix = level === 1 ? ansi.accentBold("▌ ") : level === 2 ? ansi.accent("▸ ") : "";
      const style = level <= 2 ? (s: string) => ansi.bold(ansi.bright(s)) : ansi.accentBold;
      return token({
        entries: [
          { kind: "flow", text: children, first: prefix, rest: level <= 2 ? "  " : "", style },
        ],
      });
    },
    paragraph(children) {
      return token({ entries: [{ kind: "flow", text: children, first: "", rest: "" }] });
    },
    blockquote(children) {
      const bar = `${ansi.subtle("│")} `;
      return token({
        entries: indent(
          joinBlocks(parse(children), () => true),
          bar,
          bar,
          ansi.muted,
        ),
      });
    },
    code(children, meta) {
      const lang = meta?.language?.trim();
      const header = lang ? `${ansi.subtle("╭─")} ${ansi.muted(lang)}` : ansi.subtle("╭──");
      const gutter = `${ansi.subtle("│")} `;
      const body: Entry[] = children
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => ({
          kind: "flow",
          text: line,
          first: gutter,
          rest: gutter,
          style: ansi.bright,
          code: true,
        }));
      return token({
        entries: [
          { kind: "line", text: header },
          ...body,
          { kind: "line", text: ansi.subtle("╰──") },
        ],
      });
    },
    list(children) {
      return token({ entries: joinBlocks(parse(children), () => false), list: true });
    },
    listItem(children, meta) {
      const marker = meta.ordered ? `${(meta.start ?? 1) + meta.index}.` : "•";
      const pad = " ".repeat(Bun.stringWidth(marker) + 1);
      const entries = joinBlocks(parse(children), (a, b) => !a.list && !b.list);
      if (entries.length === 0)
        return token({ entries: [{ kind: "line", text: ansi.accent(marker) }] });
      return token({ entries: indent(entries, `${ansi.accent(marker)} `, pad) });
    },
    hr() {
      return token({
        entries: [{ kind: "line", text: ansi.subtle("─".repeat(Math.min(width, 60))) }],
      });
    },
    table(children) {
      return token({
        entries: [{ kind: "table", rows: collectRows(children, blocks), prefix: "" }],
      });
    },
    thead(children) {
      return token({
        entries: [],
        rows: collectRows(children, blocks).map((r) => ({ ...r, header: true })),
      });
    },
    tbody(children) {
      return token({ entries: [], rows: collectRows(children, blocks) });
    },
    tr(children) {
      const cells = tokensIn(children, blocks).flatMap((b) => (b.cell ? [b.cell] : []));
      return token({ entries: [], rows: [{ cells, header: false }] });
    },
    th(children, meta) {
      return token({
        entries: [],
        cell: { text: children.trim(), ...(meta?.align ? { align: meta.align } : {}) },
      });
    },
    td(children, meta) {
      return token({
        entries: [],
        cell: { text: children.trim(), ...(meta?.align ? { align: meta.align } : {}) },
      });
    },
    strong(children) {
      return ansi.bold(children);
    },
    emphasis(children) {
      return ansi.italic(children);
    },
    strikethrough(children) {
      return ansi.strikethrough(ansi.muted(children));
    },
    codespan(children) {
      return ansi.inlineCode(children);
    },
    link(children, { href }) {
      if (!href) return children;
      if (/^(https?:|file:|mailto:)/i.test(href)) {
        return osc8Link(href, ansi.teal(ansi.underline(children)));
      }
      const [filePart, hash] = href.split("#");
      if (!filePart) return children;
      const lineMatch = hash ? /^L(\d+)/i.exec(hash) : null;
      const line = lineMatch ? Number(lineMatch[1]) : undefined;
      return fileLink(path.resolve(opts.workspaceRoot, filePart), children, line);
    },
    text(children) {
      return children;
    },
  });

  const lines = layout(
    joinBlocks(parse(rendered), () => true),
    width,
  );
  return lines.map((line) => (line === "" ? "" : `${LEFT_PAD}${line}`)).join("\n");
}

export function sanitizeText(text: string): string {
  return stripControl(text).replaceAll(TOKEN_OPEN, "").replaceAll(TOKEN_CLOSE, "");
}

/** Split callback output into blocks: tokens become their block, loose inline text a paragraph. */
function parseBlocks(children: string, blocks: readonly Block[]): Block[] {
  const out: Block[] = [];
  let last = 0;
  const pushText = (text: string) => {
    const trimmed = text.replace(/^\n+|\s+$/g, "");
    if (trimmed !== "")
      out.push({ entries: [{ kind: "flow", text: trimmed, first: "", rest: "" }] });
  };
  for (const match of children.matchAll(TOKEN)) {
    pushText(children.slice(last, match.index));
    const block = blocks[Number(match[1])];
    if (block) out.push(block);
    last = match.index + match[0].length;
  }
  pushText(children.slice(last));
  return out;
}

function tokensIn(children: string, blocks: readonly Block[]): Block[] {
  return [...children.matchAll(TOKEN)].flatMap((m) => {
    const block = blocks[Number(m[1])];
    return block ? [block] : [];
  });
}

function collectRows(children: string, blocks: readonly Block[]): Row[] {
  return tokensIn(children, blocks).flatMap((b) => b.rows ?? []);
}

function joinBlocks(blocks: readonly Block[], gap: (a: Block, b: Block) => boolean): Entry[] {
  const out: Entry[] = [];
  let prev: Block | undefined;
  for (const block of blocks) {
    if (block.entries.length === 0) continue;
    if (prev && gap(prev, block)) out.push({ kind: "blank" });
    out.push(...block.entries);
    prev = block;
  }
  return out;
}

/** Prefix the first row with `first` and every later row with `rest`. */
function indent(entries: readonly Entry[], first: string, rest: string, style?: Style): Entry[] {
  let isFirst = true;
  return entries.map((entry): Entry => {
    if (entry.kind === "blank") return entry;
    const lead = isFirst ? first : rest;
    isFirst = false;
    if (entry.kind === "line") return { kind: "line", text: lead + entry.text };
    if (entry.kind === "table") return { ...entry, prefix: rest + entry.prefix };
    const inner = entry.style;
    const composed = style && inner ? (s: string) => style(inner(s)) : (style ?? inner);
    return {
      ...entry,
      first: lead + entry.first,
      rest: rest + entry.rest,
      ...(composed ? { style: composed } : {}),
    };
  });
}

function layout(entries: readonly Entry[], width: number): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    switch (entry.kind) {
      case "blank":
        if (out.length > 0 && out.at(-1) !== "") out.push("");
        break;
      case "line":
        out.push(clip(entry.text, width));
        break;
      case "flow":
        out.push(...layoutFlow(entry, width));
        break;
      case "table":
        out.push(...layoutTable(entry, width));
        break;
    }
  }
  while (out.at(-1) === "") out.pop();
  return out;
}

function layoutFlow(flow: Flow, width: number): string[] {
  const avail = Math.max(
    1,
    width - Math.max(Bun.stringWidth(flow.first), Bun.stringWidth(flow.rest)),
  );
  const style = flow.style ?? ((s: string) => s);
  const rows: string[] = [];
  for (const source of flow.text.split("\n")) {
    const wrapped =
      Bun.stringWidth(source) <= avail
        ? [source]
        : Bun.wrapAnsi(
            source,
            avail,
            flow.code
              ? { hard: true, wordWrap: false, trim: false }
              : { hard: true, wordWrap: true },
          ).split("\n");
    rows.push(...wrapped);
  }
  return rows.map((row, i) => `${i === 0 ? flow.first : flow.rest}${row === "" ? "" : style(row)}`);
}

function layoutTable(table: Table, width: number): string[] {
  const columns = Math.max(0, ...table.rows.map((r) => r.cells.length));
  if (columns === 0) return [];
  const sep = ansi.subtle(" │ ");
  const avail = Math.max(
    columns * MIN_COLUMN,
    width - Bun.stringWidth(table.prefix) - 3 * (columns - 1),
  );
  const widths = Array.from({ length: columns }, (_, c) =>
    Math.max(MIN_COLUMN, ...table.rows.map((r) => Bun.stringWidth(r.cells[c]?.text ?? ""))),
  );
  while (widths.reduce((a, b) => a + b, 0) > avail) {
    const widest = widths.indexOf(Math.max(...widths));
    if ((widths[widest] ?? 0) <= MIN_COLUMN) break;
    widths[widest] = (widths[widest] ?? MIN_COLUMN) - 1;
  }

  const out: string[] = [];
  table.rows.forEach((row, r) => {
    const cells = widths.map((w, c) => {
      const cell = row.cells[c];
      const text = cell?.text ?? "";
      const lines =
        Bun.stringWidth(text) <= w
          ? [text]
          : Bun.wrapAnsi(text, w, { hard: true, wordWrap: true }).split("\n");
      return { lines, align: cell?.align, w };
    });
    const height = Math.max(...cells.map((c) => c.lines.length));
    for (let i = 0; i < height; i++) {
      const parts = cells.map(({ lines, align, w }) => {
        const text = lines[i] ?? "";
        const padded = alignCell(text, w, align);
        return row.header ? ansi.bold(padded) : padded;
      });
      out.push(`${table.prefix}${parts.join(sep)}`.trimEnd());
    }
    if (row.header && !table.rows[r + 1]?.header) {
      out.push(`${table.prefix}${ansi.subtle(widths.map((w) => "─".repeat(w)).join("─┼─"))}`);
    }
  });
  return out;
}

function alignCell(text: string, width: number, align: Align | undefined): string {
  const gap = Math.max(0, width - Bun.stringWidth(text));
  if (align === "right") return `${" ".repeat(gap)}${text}`;
  if (align === "center") {
    const left = Math.floor(gap / 2);
    return `${" ".repeat(left)}${text}${" ".repeat(gap - left)}`;
  }
  return `${text}${" ".repeat(gap)}`;
}

function clip(text: string, width: number): string {
  if (Bun.stringWidth(text) <= width) return text;
  return `${Bun.sliceAnsi(text, 0, Math.max(0, width - 1))}…${ansi.reset}`;
}
