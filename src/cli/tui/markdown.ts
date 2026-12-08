import path from "node:path";
import { ansi, fileLink, osc8Link } from "./theme";

const LEFT_PADDING = 2;
const RIGHT_PADDING = 2;
const LEFT_PAD = " ".repeat(LEFT_PADDING);

export interface MarkdownOptions {
  readonly workspaceRoot: string;
  readonly cols: number;
}

/**
 * Render markdown to ANSI-styled terminal output using Bun's built-in markdown engine:
 * - Inline backtick spans (`` `cmd` ``) get a distinct amber-on-slate accent pill.
 * - Links to local workspace files become clickable OSC 8 `file://` hyperlinks.
 * - Code blocks get a clean left gutter and dimmed language header.
 * - Prose, headings, lists, and blockquotes word-wrap with symmetric left/right breathing room.
 */
export function renderMarkdown(md: string, opts: MarkdownOptions): string {
  const width = Math.max(20, opts.cols - LEFT_PADDING - RIGHT_PADDING);
  const rendered = Bun.markdown.render(md, {
    heading(children, { level }) {
      const prefix = level === 1 ? ansi.accentBold("▌ ") : level === 2 ? ansi.accent("▸ ") : "";
      const prefixWidth = level <= 2 ? 2 : 0;
      const wrapped = wrapPreservingAnsi(children, Math.max(16, width - prefixWidth)).split("\n");
      const style = (s: string) => (level <= 2 ? ansi.bold(ansi.bright(s)) : ansi.accentBold(s));
      const lines = wrapped.map((line, i) =>
        i === 0 ? `${prefix}${style(line)}` : `${" ".repeat(prefixWidth)}${style(line)}`,
      );
      return `${lines.join("\n")}\n\n`;
    },
    paragraph(children) {
      return `${wrapPreservingAnsi(children, width)}\n\n`;
    },
    blockquote(children) {
      const lines = wrapPreservingAnsi(children.trimEnd(), Math.max(16, width - 2))
        .split("\n")
        .map((line) => `${ansi.subtle("│")} ${ansi.muted(line)}`);
      return `${lines.join("\n")}\n\n`;
    },
    code(children, meta) {
      const lang = meta?.language?.trim();
      const header = lang
        ? `${ansi.subtle("╭─")} ${ansi.muted(lang)}\n`
        : `${ansi.subtle("╭──")}\n`;
      const bodyLines = children
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => `${ansi.subtle("│")} ${ansi.bright(line)}`);
      return `${header}${bodyLines.join("\n")}\n${ansi.subtle("╰──")}\n\n`;
    },
    list(children) {
      return `${children}\n`;
    },
    listItem(children) {
      const wrapped = wrapPreservingAnsi(children.trimEnd(), Math.max(16, width - 2));
      const lines = wrapped.split("\n");
      const first = `${ansi.accent("•")} ${lines[0] ?? ""}`;
      const rest = lines.slice(1).map((l) => (l === "" ? "" : `  ${l}`));
      return `${[first, ...rest].join("\n")}\n`;
    },
    hr() {
      return `${ansi.subtle("─".repeat(Math.min(width, 60)))}\n\n`;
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
      // Treat relative markdown links as clickable workspace file links.
      const [filePart, hash] = href.split("#");
      if (!filePart) return children;
      const lineMatch = hash ? /^L(\d+)/i.exec(hash) : null;
      const line = lineMatch ? Number(lineMatch[1]) : undefined;
      const abs = path.resolve(opts.workspaceRoot, filePart);
      return fileLink(abs, children, line);
    },
    text(children) {
      return children;
    },
  });

  const cleaned = rendered.replace(/\n{3,}/g, "\n\n").trimEnd();
  if (cleaned === "") return "";
  return cleaned
    .split("\n")
    .map((line) => (line === "" ? "" : `${LEFT_PAD}${line}`))
    .join("\n");
}

function wrapPreservingAnsi(text: string, cols: number): string {
  // OSC 8 hyperlinks can confuse naive line wrappers if split mid-link; keep lines with OSC 8 intact
  // when they already fit, and use Bun.wrapAnsi otherwise.
  return text
    .split("\n")
    .map((line) => {
      if (Bun.stringWidth(line) <= cols) return line;
      return Bun.wrapAnsi(line, cols, { hard: true, wordWrap: true });
    })
    .join("\n");
}
