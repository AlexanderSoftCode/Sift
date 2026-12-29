import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { runAgent } from "../agent/loop";
import { Output } from "../cli/output";
import { MemoryStream } from "../cli/test_streams";
import { LocalExecutor } from "../exec/local";
import { calls, ScriptedProvider, text, toolCall } from "../provider/scripted";
import { tempDirs } from "../test_dir";
import { createBashTool } from "../tools/bash";
import { editFileTool } from "../tools/edit_file";
import { readFileTool } from "../tools/read_file";
import { ReadTracker } from "../tools/read_tracker";
import { createRegistry } from "../tools/registry";
import { Workspace } from "../tools/workspace";
import { writeFileTool } from "../tools/write_file";
import { logChange } from "./changes";
import { readLog } from "./reader";
import { createRecorder } from "./recorder";
import { replayChanges } from "./replay";
import type { LoggedChange, LogRecord } from "./schema";

const BOM = "\uFEFF";
const SECRET = "sk-secret-value";
const tempDir = tempDirs("sift-replay-");

type Step = [tool: string, args: Record<string, unknown>];
const read = (file: string): Step => ["read_file", { path: file }];
const write = (file: string, content: string): Step => ["write_file", { path: file, content }];
const edit = (file: string, old_string: string, new_string: string): Step => [
  "edit_file",
  { path: file, old_string, new_string },
];
const bash = (command: string): Step => ["bash", { command }];

/** Runs the real tools in one agent run, then reads its log back. */
async function runTools(start: Record<string, string>, steps: Step[]) {
  const dir = tempDir();
  const root = path.join(dir, "work");
  const runs = path.join(dir, "runs");
  await mkdir(root);
  const starting = new Map<string, Uint8Array>();
  for (const [name, content] of Object.entries(start)) {
    await Bun.write(path.join(root, name), content);
    starting.set(name, new TextEncoder().encode(content));
  }
  const out = new Output(new MemoryStream(), new MemoryStream());
  out.redact(SECRET);
  const tools = [readFileTool, writeFileTool, editFileTool, createBashTool(new LocalExecutor())];
  const recorder = createRecorder({
    dir: runs,
    tools: [],
    scrub: (s) => out.scrubLog(s),
    warn: (message) => {
      throw new Error(message);
    },
  });
  recorder.start([], { provider: "test", model: "test" });
  const errors: string[] = [];
  await runAgent({
    provider: new ScriptedProvider([
      ...steps.map(([tool, args], i) => ({ reply: calls(toolCall(`c${i}`, tool, args)) })),
      { reply: text("done") },
    ]),
    registry: createRegistry(tools),
    ctx: { ws: new Workspace(root), reads: new ReadTracker() },
    messages: [],
    emit(event) {
      recorder.record(event);
      if (event.type === "tool_end" && event.error) errors.push(event.content);
    },
  });
  recorder.close();
  expect(errors).toEqual([]);
  const { records } = await readLog(path.join(runs, String(readdirSync(runs)[0]), "events.jsonl"));
  const onDisk = (name: string) => Bun.file(path.join(root, name)).bytes();
  return { records, starting, onDisk, replay: replayChanges(records, starting) };
}

const loggedChanges = (records: readonly LogRecord[]) =>
  records.flatMap((r) => (r.type === "tool_end" && r.data.change ? [r.data.change] : []));
const outcomes = (replay: ReturnType<typeof replayChanges>) => replay.changes.map((c) => c.outcome);

test("replaying a run's diffs reproduces every file byte for byte", async () => {
  const { replay, onDisk, starting } = await runTools(
    {
      "crlf.txt": "one\r\ntwo\r\nthree\r\n",
      "bom.txt": `${BOM}one\r\ntwo`,
      "bom2.txt": `${BOM}${BOM}one\n`,
      "mixed.txt": "a\r\nb\nc\rd",
      "empty.txt": "",
      "untouched.txt": "same",
    },
    [
      ...["crlf.txt", "bom.txt", "bom2.txt", "mixed.txt", "empty.txt"].map(read),
      edit("crlf.txt", "two", "2\n2.5"),
      write("crlf.txt", "zero\n2\nthree"),
      edit("bom.txt", "one", "1"),
      write("bom.txt", "1\nlast\n"),
      write("bom.txt", ""),
      edit("bom2.txt", "one", "1"),
      write("mixed.txt", "a\nb\nc\rd\n"),
      write("empty.txt", "\uD800 no newline"),
      edit("empty.txt", "no newline", "still none"),
      write("src/deep/new.txt", `${BOM}x\r\n`),
      edit("src/deep/new.txt", "x", ""),
      write("blank.txt", ""),
      write("blank.txt", "+a\n-b\n"),
      write("blank.txt", ""),
    ],
  );
  expect(new Set(outcomes(replay))).toEqual(new Set(["applied"]));
  expect(replay.changes).toHaveLength(14);
  expect([...replay.files.keys()].sort()).toEqual(
    [...starting.keys(), "src/deep/new.txt", "blank.txt"].sort(),
  );
  for (const [name, bytes] of replay.files) expect(bytes).toEqual(await onDisk(name));
});

test("a shell edit is a mismatch, and only that file loses its contents", async () => {
  const { replay, records } = await runTools({ "a.txt": "one\ntwo\n", "b.txt": "b\n" }, [
    read("a.txt"),
    read("b.txt"),
    edit("a.txt", "one", "1"),
    bash("sed 's/two/2/' a.txt > tmp && cat tmp > a.txt && rm tmp"),
    read("a.txt"),
    edit("a.txt", "2", "II"),
    edit("a.txt", "1", "I"),
    edit("b.txt", "b", "B"),
  ]);
  expect(outcomes(replay)).toEqual(["applied", "mismatch", "unverified", "applied"]);
  const [first, second] = loggedChanges(records);
  expect(replay.changes[1]).toMatchObject({
    path: "a.txt",
    expected: first?.afterHash,
    actual: second?.beforeHash,
  });
  expect([...replay.files.keys()]).toEqual(["b.txt"]);
});

test("files the shell deleted or created are mismatches, and a new create restores the contents", async () => {
  const { replay, onDisk } = await runTools({ "a.txt": "one\n" }, [
    bash("rm a.txt && echo shell > b.txt"),
    write("a.txt", "new\n"),
    edit("a.txt", "new", "newer"),
    read("b.txt"),
    edit("b.txt", "shell", "tool"),
  ]);
  expect(outcomes(replay)).toEqual(["mismatch", "applied", "mismatch"]);
  expect(replay.changes[0]).toHaveProperty("actual", undefined);
  expect(replay.changes[2]).toHaveProperty("expected", undefined);
  expect([...replay.files.keys()]).toEqual(["a.txt"]);
  expect(replay.files.get("a.txt")).toEqual(await onDisk("a.txt"));
});

test("a redacted diff is its own outcome, and the hash chain continues past it", async () => {
  const { replay } = await runTools({ "a.txt": "one\n", "b.txt": "[redacted]\n" }, [
    read("a.txt"),
    read("b.txt"),
    edit("a.txt", "one", `key=${SECRET}`),
    edit("a.txt", SECRET, "none"),
    write("a.txt", "clean\n"),
    edit("a.txt", "clean", "cleaner"),
    bash("echo shell >> a.txt"),
    read("a.txt"),
    edit("a.txt", "cleaner", SECRET),
    edit("b.txt", "[redacted]", "plain"),
  ]);
  expect(outcomes(replay)).toEqual([
    "redacted",
    "redacted",
    "unverified",
    "unverified",
    "mismatch",
    "applied",
  ]);
  expect([...replay.files.keys()]).toEqual(["b.txt"]);
});

test("files that share a redacted path don't break each other's chain", async () => {
  const { replay } = await runTools({}, [
    write(`${SECRET}/a.txt`, "a\n"),
    edit(`${SECRET}/a.txt`, "a", "b"),
    write(`x/${SECRET}`, "a\n"),
  ]);
  expect(outcomes(replay)).toEqual(["redacted", "redacted", "redacted"]);
  expect(replay.files.size).toBe(0);
});

test("an edit next to an unchanged credential replays", async () => {
  const { replay, onDisk } = await runTools({ ".env": `PORT=1\nKEY=${SECRET}\nHOST=a\n` }, [
    read(".env"),
    edit(".env", "PORT=1", "PORT=2"),
    edit(".env", "HOST=a", "HOST=b"),
  ]);
  expect(outcomes(replay)).toEqual(["applied", "applied"]);
  expect(replay.files.get(".env")).toEqual(await onDisk(".env"));
});

test("a redacted path leaves out every file that may be the changed one", async () => {
  const { replay } = await runTools(
    { [`${SECRET}.txt`]: "a\n", "same.txt": "a\n", "other.txt": "b\n" },
    [
      read(`${SECRET}.txt`),
      read("same.txt"),
      edit(`${SECRET}.txt`, "a", "z"),
      edit("same.txt", "a", "c"),
    ],
  );
  expect(outcomes(replay)).toEqual(["redacted", "unverified"]);
  expect([...replay.files.keys()]).toEqual(["other.txt"]);
});

const encode = (text: string) => new TextEncoder().encode(text);
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

function logEdit(before: string, after: string): LoggedChange {
  const hashes = { beforeHash: sha256(before), afterHash: sha256(after) };
  return logChange({ path: "a", absPath: "/a", kind: "edit", before, after, ...hashes }, (s) => s);
}

function replayOne(before: string, change: LoggedChange) {
  const data = { callId: "a", content: "", change };
  return replayChanges(
    [{ v: 1, seq: 1, elapsedMs: 0, agentId: "0", type: "tool_end", data }],
    new Map([["a", encode(before)]]),
  );
}

test("wrong starting files are a mismatch", () => {
  const change = logEdit("one\ntwo\n", "1\ntwo\n");
  const replay = replayOne("one\ntwo", change);
  expect(outcomes(replay)).toEqual(["mismatch"]);
  expect(replay.files.size).toBe(0);
});

// Except for the last two, the damaged change still produces the logged after-hash.
test.each<[string, Partial<LoggedChange>, "applied" | "corrupt" | "mismatch"]>([
  ["nothing", {}, "applied"],
  ["removed text", { diff: [{ start: 1, removed: "B\n", added: "x\ny\n" }] }, "corrupt"],
  [
    "a start past the end",
    {
      diff: [
        { start: 1, removed: "b\n", added: "x\ny\n" },
        { start: 9, removed: "", added: "" },
      ],
    },
    "corrupt",
  ],
  [
    "overlapping hunks",
    {
      diff: [
        { start: 1, removed: "b\n", added: "x\n" },
        { start: 1, removed: "b\n", added: "y\n" },
      ],
    },
    "corrupt",
  ],
  ["the before-hash", { beforeHash: "0".repeat(64) }, "mismatch"],
  ["added text", { diff: [{ start: 1, removed: "b\n", added: "x\nY\n" }] }, "corrupt"],
  ["the after-hash", { afterHash: "0".repeat(64) }, "corrupt"],
])("a logged change with damage to %s", (_, damage, outcome) => {
  const change = { ...logEdit("a\nb\n", "a\nx\ny\n"), ...damage };
  const replay = replayOne("a\nb\n", change);
  expect(outcomes(replay)).toEqual([outcome]);
  expect(replay.files.size).toBe(outcome === "applied" ? 1 : 0);
});

test("arbitrary contents and rewrites too large to match by line replay exactly", () => {
  const tokens = ["a", "b", " ", "\n", "\n", "\r\n", "\r", BOM, "\u2028", "\0", "🐈"];
  let state = 7;
  const below = (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % n;
  };
  const text = (max: number) =>
    Array.from({ length: below(max) }, () => tokens[below(tokens.length)]).join("");
  const pairs = Array.from({ length: 3000 }, (_, i): [string, string] => {
    const before = text(60);
    const at = below(before.length + 1);
    // toWellFormed because slicing can split an emoji, which no file on disk can hold.
    const edited = before.slice(0, at) + text(6) + before.slice(at + below(5));
    return [before, i % 2 ? edited.toWellFormed() : text(60)];
  });
  pairs.push(["one\n".repeat(501), "two\r\n".repeat(501)]);
  for (const [before, after] of pairs) {
    const replay = replayOne(before, logEdit(before, after));
    if (!Bun.deepEquals(replay.files.get("a"), encode(after))) {
      throw new Error(`round trip failed: ${JSON.stringify({ before, after })}`);
    }
  }
});
