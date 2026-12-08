import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../tools/workspace";
import {
  buildContextMessage,
  CONTEXT_FILE_MAX_BYTES,
  type ContextFile,
  loadContextFile,
  localDate,
  ONE_SHOT_NOTICE,
} from "./context";

const ENV = {
  os: "linux x64",
  workspace: "/work/repo",
  date: "2026-12-06",
  mode: "one-shot" as const,
};

let base: string;
let root: string;
let ws: Workspace;
let warnings: string[];

beforeEach(async () => {
  base = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-context-")));
  root = path.join(base, "repo");
  await mkdir(root);
  ws = new Workspace(root);
  warnings = [];
});

afterEach(async () => {
  await chmod(root, 0o755).catch(() => {});
  await rm(base, { recursive: true, force: true });
});

function load() {
  return loadContextFile(ws, (m) => warnings.push(m));
}

describe("loadContextFile", () => {
  test("no file gives undefined and no warning", async () => {
    expect(await load()).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  test("AGENTS.md wins over CLAUDE.md", async () => {
    await writeFile(path.join(root, "AGENTS.md"), "agents\n");
    await writeFile(path.join(root, "CLAUDE.md"), "claude\n");
    expect(await load()).toEqual({
      name: "AGENTS.md",
      text: "agents\n",
      totalBytes: 7,
      shownBytes: 7,
    });
  });

  test("CLAUDE.md is used when there is no AGENTS.md", async () => {
    await writeFile(path.join(root, "CLAUDE.md"), "claude");
    expect((await load())?.name).toBe("CLAUDE.md");
  });

  test("names are exact: agents.md is not loaded, even on a case-insensitive filesystem", async () => {
    await writeFile(path.join(root, "agents.md"), "lower");
    expect(await load()).toBeUndefined();

    const caseInsensitiveWs = {
      root: ws.root,
      async resolve(input: string) {
        if (input === "AGENTS.md") return { abs: path.join(root, "agents.md"), rel: "agents.md" };
        return ws.resolve(input);
      },
    } as Workspace;
    expect(await loadContextFile(caseInsensitiveWs, (m) => warnings.push(m))).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  test("an unreadable workspace root warns and returns undefined", async () => {
    if (process.getuid?.() === 0) return;
    await writeFile(path.join(root, "AGENTS.md"), "agents\n");
    await chmod(root, 0o000);
    expect(await load()).toBeUndefined();
    expect(warnings).toEqual(["skipping context files: cannot read workspace root (EACCES)"]);
  });

  test("an AGENTS.md directory counts as absent", async () => {
    await mkdir(path.join(root, "AGENTS.md"));
    await writeFile(path.join(root, "CLAUDE.md"), "claude");
    expect((await load())?.name).toBe("CLAUDE.md");
    expect(warnings).toEqual([]);
  });

  test("a symlink inside the workspace is followed and keeps the name it was found under", async () => {
    await writeFile(path.join(root, "CLAUDE.md"), "shared\n");
    await symlink("CLAUDE.md", path.join(root, "AGENTS.md"));
    expect(await load()).toMatchObject({ name: "AGENTS.md", text: "shared\n" });
  });

  test("a symlink leading outside the workspace is skipped with a warning, then CLAUDE.md is tried", async () => {
    await writeFile(path.join(base, "secret"), "API_KEY=sk-123\n");
    await symlink(path.join(base, "secret"), path.join(root, "AGENTS.md"));
    await writeFile(path.join(root, "CLAUDE.md"), "claude");
    const loaded = await load();
    expect(loaded?.name).toBe("CLAUDE.md");
    expect(warnings).toEqual(["skipping AGENTS.md: path escapes workspace via symlink: AGENTS.md"]);
  });

  test("a dangling symlink is skipped with a warning", async () => {
    await symlink("missing.md", path.join(root, "AGENTS.md"));
    expect(await load()).toBeUndefined();
    expect(warnings).toEqual([
      "skipping AGENTS.md: path goes through a dangling symlink: AGENTS.md",
    ]);
  });

  test("a file that is not valid UTF-8 is skipped with a warning", async () => {
    await writeFile(path.join(root, "AGENTS.md"), new Uint8Array([0x61, 0xff, 0x62]));
    expect(await load()).toBeUndefined();
    expect(warnings).toEqual(["skipping AGENTS.md: not valid UTF-8"]);
  });

  test("a leading BOM is dropped", async () => {
    await writeFile(path.join(root, "AGENTS.md"), new Uint8Array([0xef, 0xbb, 0xbf, 0x61]));
    expect((await load())?.text).toBe("a");
  });

  test("a file at the cap is sent whole", async () => {
    const text = `${"x".repeat(CONTEXT_FILE_MAX_BYTES - 1)}\n`;
    await writeFile(path.join(root, "AGENTS.md"), text);
    expect(await load()).toMatchObject({ text, shownBytes: CONTEXT_FILE_MAX_BYTES });
    expect(warnings).toEqual([]);
  });

  test("a larger file is cut after the last newline before the cap, with a warning", async () => {
    const line = `${"y".repeat(99)}\n`;
    const text = line.repeat(400);
    await writeFile(path.join(root, "AGENTS.md"), text);
    const loaded = await load();
    const shown = Math.floor(CONTEXT_FILE_MAX_BYTES / 100) * 100;
    expect(loaded).toMatchObject({ totalBytes: 40_000, shownBytes: shown });
    expect(loaded?.text).toBe(line.repeat(shown / 100));
    expect(warnings).toEqual([
      `AGENTS.md is 40000 bytes; only the first ${shown} are sent to the model`,
    ]);
  });

  test("a long file without newlines is cut on a character boundary", async () => {
    const text = "é".repeat(CONTEXT_FILE_MAX_BYTES);
    await writeFile(path.join(root, "AGENTS.md"), text);
    const loaded = await load();
    expect(loaded?.shownBytes).toBe(CONTEXT_FILE_MAX_BYTES);
    expect(loaded?.text).toBe("é".repeat(CONTEXT_FILE_MAX_BYTES / 2));
  });

  test("an odd cap position backs off to the start of the character", async () => {
    const text = `a${"é".repeat(CONTEXT_FILE_MAX_BYTES)}`;
    await writeFile(path.join(root, "AGENTS.md"), text);
    const loaded = await load();
    expect(loaded?.shownBytes).toBe(CONTEXT_FILE_MAX_BYTES - 1);
    expect(loaded?.text).toBe(`a${"é".repeat(CONTEXT_FILE_MAX_BYTES / 2 - 1)}`);
  });
});

describe("buildContextMessage", () => {
  test("without a file: environment, then the prompt", () => {
    expect(buildContextMessage(undefined, ENV, "fix the test")).toBe(
      `<environment>\nOS: linux x64\nWorkspace: /work/repo\nDate: 2026-12-06\n${ONE_SHOT_NOTICE}\n</environment>\n\nfix the test`,
    );
  });

  test("with a file: instructions first, then environment, then the prompt", () => {
    const file: ContextFile = {
      name: "AGENTS.md",
      text: "Use bun.\n",
      totalBytes: 9,
      shownBytes: 9,
    };
    expect(buildContextMessage(file, ENV, "task")).toBe(
      '<project_instructions path="AGENTS.md">\n' +
        "The repository's AGENTS.md. Follow it where it applies; the user's request takes precedence if they conflict.\n\n" +
        "Use bun.\n" +
        "</project_instructions>\n\n" +
        `<environment>\nOS: linux x64\nWorkspace: /work/repo\nDate: 2026-12-06\n${ONE_SHOT_NOTICE}\n</environment>\n\n` +
        "task",
    );
  });

  test("interactive mode adds no mode line", () => {
    expect(buildContextMessage(undefined, { ...ENV, mode: "interactive" }, "t")).toBe(
      "<environment>\nOS: linux x64\nWorkspace: /work/repo\nDate: 2026-12-06\n</environment>\n\nt",
    );
  });

  test("a file without a final newline gets one before the closing tag", () => {
    const file: ContextFile = { name: "CLAUDE.md", text: "rule", totalBytes: 4, shownBytes: 4 };
    expect(buildContextMessage(file, ENV, "t")).toContain(
      "precedence if they conflict.\n\nrule\n</project_instructions>",
    );
  });

  test("a truncated file ends with the notice naming the file to read", () => {
    const file: ContextFile = { name: "CLAUDE.md", text: "a\n", totalBytes: 50_000, shownBytes: 2 };
    expect(buildContextMessage(file, ENV, "t")).toContain(
      "a\n[truncated: first 2 of 50000 bytes shown; read CLAUDE.md for the rest]\n</project_instructions>",
    );
  });

  test("the same inputs give the same bytes", () => {
    const file: ContextFile = { name: "AGENTS.md", text: "x", totalBytes: 1, shownBytes: 1 };
    expect(buildContextMessage(file, ENV, "t")).toBe(buildContextMessage(file, ENV, "t"));
  });
});

describe("localDate", () => {
  test("formats the local calendar day with zero padding", () => {
    expect(localDate(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
  });
});
