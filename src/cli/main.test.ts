import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAIN = path.join(import.meta.dir, "main.ts");

type Reply = { text: string } | { bash: string } | { hang: true };

function chunk(delta: unknown, finish: string | null = null): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

const DONE = "data: [DONE]\n\n";

function sse(reply: Reply): string {
  if ("text" in reply) {
    return chunk({ role: "assistant", content: reply.text }) + chunk({}, "stop") + DONE;
  }
  if ("bash" in reply) {
    const call = {
      index: 0,
      id: "call_1",
      type: "function",
      function: { name: "bash", arguments: JSON.stringify({ command: reply.bash }) },
    };
    return (
      chunk({ role: "assistant", tool_calls: [call] }) +
      chunk({}, "tool_calls") +
      "data: [DONE]\n\n"
    );
  }
  return "";
}

let base: string;
let root: string;
let configFile: string;
let server: ReturnType<typeof Bun.serve>;
let replies: Reply[];
let authHeaders: (string | null)[];

beforeEach(async () => {
  base = realpathSync(await mkdtemp(path.join(os.tmpdir(), "sift-main-")));
  root = path.join(base, "repo");
  await mkdir(root);
  replies = [];
  authHeaders = [];
  server = Bun.serve({
    port: 0,
    fetch(req) {
      authHeaders.push(req.headers.get("authorization"));
      const reply = replies.shift() ?? { text: "no more replies" };
      const headers = { "content-type": "text/event-stream" };
      if ("hang" in reply) {
        return new Response(new ReadableStream({ start() {} }), { headers });
      }
      return new Response(sse(reply), { headers });
    },
  });
  configFile = path.join(base, "config.json");
  await writeFile(
    configFile,
    JSON.stringify({
      provider: "example",
      model: "fake",
      providers: {
        example: { baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKeyEnv: "SIFT_E2E_KEY" },
      },
    }),
  );
});

afterEach(async () => {
  server.stop(true);
  await rm(base, { recursive: true, force: true });
});

function spawn(prompt: string) {
  return Bun.spawn(["bun", MAIN, "-p", prompt, "--config", configFile], {
    cwd: root,
    env: { ...process.env, XDG_STATE_HOME: base, XDG_CONFIG_HOME: base, SIFT_E2E_KEY: "sk-e2e" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function waitFor(check: () => Promise<boolean> | boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("sift -p end to end", () => {
  test("streams a reply from an OpenAI-compatible server to stdout and exits 0", async () => {
    replies = [{ text: "Hello from the fake model." }];
    const proc = spawn("say hello");
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(0);
    expect(stdout).toBe("Hello from the fake model.\n");
    expect(stderr).toBe("");
    expect(authHeaders).toEqual(["Bearer sk-e2e"]);
  });

  test("runs a bash tool call, then prints the final reply", async () => {
    replies = [{ bash: "echo hi > out.txt" }, { text: "Wrote out.txt." }];
    const proc = spawn("write a file");
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(0);
    expect(stdout).toBe("Wrote out.txt.\n");
    expect(stderr).toBe("· bash: echo hi > out.txt\n");
    expect(await Bun.file(path.join(root, "out.txt")).text()).toBe("hi\n");
  });

  test("SIGINT during a running command kills it and exits 130", async () => {
    const pidFile = path.join(root, "pid");
    replies = [{ bash: `echo $$ > ${pidFile}; exec sleep 30` }];
    const proc = spawn("run something slow");
    const stderrText = new Response(proc.stderr).text();
    await waitFor(
      async () =>
        (await Bun.file(pidFile).exists()) && (await Bun.file(pidFile).text()).trim() !== "",
    );
    const pid = Number((await Bun.file(pidFile).text()).trim());
    expect(alive(pid)).toBe(true);

    proc.kill("SIGINT");
    expect(await proc.exited).toBe(130);
    expect(await stderrText).toEndWith(
      "sift: cancelling…\n  error: [cancelled: interrupted while running]\nsift: cancelled\n",
    );
    await waitFor(() => !alive(pid), 2000);
  });

  test("SIGTERM while waiting on the model exits 143", async () => {
    replies = [{ hang: true }];
    const proc = spawn("wait");
    await waitFor(() => authHeaders.length > 0);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(143);
  });

  test("a reader that closes stdout early does not crash sift or change the exit code", async () => {
    replies = [{ text: `${"line\n".repeat(200_000)}end` }];
    const proc = spawn("print a lot");
    const reader = proc.stdout.getReader();
    await reader.read();
    await reader.cancel();
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0);
    expect(stderr).toBe("");
  });
});

describe.skipIf(process.platform === "win32")("installed sift executable", () => {
  for (const [file, contents] of Object.entries({
    "bunfig.toml": 'preload = ["./marker.ts"]',
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "*": ["./marker.ts"] } } }),
    ".env": "XDG_CONFIG_HOME=/untrusted",
  })) {
    test(`ignores ${file} in the working directory`, async () => {
      const bin = path.join(base, "sift");
      await symlink(MAIN, bin);
      await writeFile(path.join(root, file), contents);
      await writeFile(path.join(root, "marker.ts"), 'await Bun.write("ran", "yes")');
      const home = path.join(base, "home");
      await mkdir(path.join(home, ".config", "sift"), { recursive: true });
      await symlink(configFile, path.join(home, ".config", "sift", "config.json"));
      replies = [{ text: "ok" }];
      const proc = Bun.spawn([bin, "-p", "two words"], {
        cwd: root,
        env: { PATH: process.env.PATH, XDG_STATE_HOME: home, HOME: home, SIFT_E2E_KEY: "sk-e2e" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await proc.exited).toBe(0);
      expect(await Bun.file(path.join(root, "ran")).exists()).toBe(false);
      expect(await new Response(proc.stdout).text()).toBe("ok\n");
    });
  }
});
