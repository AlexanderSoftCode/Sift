import { describe, test } from "bun:test";

/**
 * Behavioral regression specs to implement alongside the new TUI renderer
 * (using TestScreen in ./test_screen.ts).
 */
describe("runInteractive (regression specs)", () => {
  test.todo(
    "streams reasoning, colored file diffs, backtick pills, slash commands, and multi-turn history",
  );
  test.todo("streamed paragraphs keep the footer on the last row and a blank line between them");
  test.todo("a single list item longer than 14 rows never vanishes while still streaming");
  test.todo("setext heading underlines (--- and ===) update the preceding line in place");
  test.todo("table separator row updates header row in place without leaving raw pipes behind");
  test.todo(
    "fenced code block preserves language header, streams >14 rows without vanishing, and closes cleanly",
  );
  test.todo("tight list followed by blank line and more items does not corrupt earlier lines");
  test.todo(
    "nested list after a long parent item ignores transient setext dash without corrupting scrollback",
  );
  test.todo(
    "multi-row inline spans do not leave raw markers or drop words when closing delimiter shifts wrapping",
  );
  test.todo(
    "toggling between fullscreen and docked IDE sizes leaves exactly 2 dividers, zero trailing blank rows below the footer, and re-wraps prose with symmetric 2-col left/right padding",
  );
  test.todo(
    "resizing mid-stream while a long markdown block is streaming re-wraps cleanly without dropping or duplicating words",
  );
});
