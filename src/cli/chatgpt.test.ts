import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SCOPES } from "../auth/client";
import { type FakeAuth, fakeAuth, ISSUED_ID, json, tokenReply } from "../auth/fake_auth";
import { NO_PLAN_SCOPE, NOT_SIGNED_IN, SIGNED_OUT } from "../auth/session";
import { type AuthState, loadAuth, saveAuth } from "../auth/store";
import { APIError } from "../provider/errors";
import { ResponsesProvider } from "../provider/responses";
import { ScriptedProvider, text } from "../provider/scripted";
import { resolveRipgrep } from "../tools/ripgrep";
import { HELP, parseCliArgs, UsageError } from "./args";
import { parseConfig } from "./config";
import type { CancelSignal, SignalSource } from "./exit";
import { Output } from "./output";
import { ProviderSet } from "./providers";
import {
  CHATGPT_BASE_URL,
  type CliOptions,
  PLAN_NOTICE,
  type ProviderSettings,
  runCli,
} from "./run";
import { MemoryStream } from "./test_streams";
import type { InteractiveOptions } from "./tui/interactive";

const TOKEN = "access-token-SECRET-123456";
const FILE = "/home/u/.config/sift/config.json";

class FakeSignals implements SignalSource {
  readonly listeners = new Map<CancelSignal, Set<() => void>>();
  on(signal: CancelSignal, listener: () => void) {
    if (!this.listeners.has(signal)) this.listeners.set(signal, new Set());
    this.listeners.get(signal)?.add(listener);
  }
  off(signal: CancelSignal, listener: () => void) {
    this.listeners.get(signal)?.delete(listener);
  }
  count(): number {
    return [...this.listeners.values()].reduce((n, set) => n + set.size, 0);
  }
}

let base: string;
let root: string;
let xdg: string;
let authDir: string;
let configFile: string;
let fake: FakeAuth;

const SIGNED_IN: AuthState = {
  version: 1,
  hostId: "urn:uuid:x",
  clientId: ISSUED_ID,
  account: { sub: "user-1", email: "dev@example.com" },
  tokens: { access: TOKEN, refresh: "refresh-0", expiresAt: Date.now() + 3_600_000, scope: SCOPES },
  noticeShown: false,
};

beforeEach(async () => {
  base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sift-chatgpt-")));
  root = path.join(base, "repo");
  mkdirSync(root);
  xdg = path.join(base, "cfg");
  authDir = path.join(xdg, "sift");
  configFile = path.join(base, "config.json");
  writeFileSync(configFile, JSON.stringify({ provider: "chatgpt", model: "gpt-test" }));
  fake = await fakeAuth();
});

afterEach(() => {
  fake.stop();
  rmSync(base, { recursive: true, force: true });
});

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly settings?: ProviderSettings;
  readonly signals: FakeSignals;
}

async function cli(argv: string[], extra: Partial<CliOptions> = {}): Promise<Run> {
  const stdout = new MemoryStream();
  const stderr = new MemoryStream();
  const signals = new FakeSignals();
  let settings: ProviderSettings | undefined;
  const code = await runCli({
    argv,
    cwd: root,
    stdout,
    stderr,
    stdinIsTTY: false,
    signals,
    exit: () => {},
    now: () => new Date(2026, 11, 8, 9, 30),
    createProvider: (s) => {
      settings = s;
      return new ScriptedProvider([{ reply: text("ok") }]);
    },
    rgPath: resolveRipgrep,
    auth: { client: fake.client({ now: Date.now }), port: 0 },
    ...extra,
    env: { XDG_STATE_HOME: base, ...(extra.env ?? { XDG_CONFIG_HOME: xdg }) },
  });
  return {
    code,
    stdout: stdout.text,
    stderr: stderr.text,
    signals,
    ...(settings ? { settings } : {}),
  };
}

const run = (extra?: Partial<CliOptions>) => cli(["-p", "do it", "--config", configFile], extra);

describe("arguments", () => {
  test("login and logout are commands without arguments", () => {
    expect(parseCliArgs(["login"])).toEqual({ kind: "login" });
    expect(parseCliArgs(["logout"])).toEqual({ kind: "logout" });
    expect(() => parseCliArgs(["login", "--config", "x"])).toThrow(
      new UsageError("sift login takes no arguments"),
    );
    expect(() => parseCliArgs(["-p", "x", "login"])).toThrow(UsageError);
  });

  test("help lists the commands and the ChatGPT config", () => {
    for (const line of [
      "       sift login | sift logout",
      "  login                     Sign in with ChatGPT without changing your configured provider",
      "  logout                    Sign out of ChatGPT and revoke the sign-in",
      '  { "provider": "chatgpt", "model": "<model>" }',
    ]) {
      expect(HELP).toContain(line);
    }
  });
});

describe("config", () => {
  test("chatgpt needs only a model", () => {
    expect(parseConfig({ provider: "chatgpt", model: "gpt-test" }, FILE)).toEqual({
      config: {
        provider: "chatgpt",
        model: "gpt-test",
        providers: {},
        contextFile: true,
        maxTurns: 200,
        maxRunTokens: 30_000_000,
      },
      warnings: [],
    });
    expect(
      parseConfig(
        { provider: "chatgpt", model: "m", contextFile: false, maxTurns: 10, maxRunTokens: 1000 },
        FILE,
      ).config,
    ).toEqual({
      provider: "chatgpt",
      providers: {},
      model: "m",
      contextFile: false,
      maxTurns: 10,
      maxRunTokens: 1000,
    });
  });

  test("baseUrl and apiKeyEnv are ignored with a warning", () => {
    const { warnings } = parseConfig(
      { provider: "chatgpt", model: "m", baseUrl: "https://x", apiKeyEnv: "K" },
      FILE,
    );
    expect(warnings).toEqual([
      `${FILE}: baseUrl is ignored with "provider": "chatgpt"`,
      `${FILE}: apiKeyEnv is ignored with "provider": "chatgpt"`,
    ]);
  });

  test("other providers and a missing model are refused", () => {
    expect(() => parseConfig({ provider: "openai", model: "m" }, FILE)).toThrow(
      `${FILE}: unknown provider "openai". Known providers: chatgpt`,
    );
    expect(() => parseConfig({ provider: "chatgpt" }, FILE)).toThrow(`${FILE}: model is required`);
  });
});

describe("ChatGPT mode", () => {
  test("not signed in exits 2 with the login hint", async () => {
    const r = await run();
    expect([r.code, r.stderr]).toEqual([2, `sift: ${NOT_SIGNED_IN}\n`]);
  });

  test("a sign-in without plan usage exits 2", async () => {
    saveAuth(authDir, {
      ...SIGNED_IN,
      tokens: { ...(SIGNED_IN.tokens as NonNullable<AuthState["tokens"]>), scope: "openid" },
    });
    const r = await run();
    expect([r.code, r.stderr]).toEqual([2, `sift: ${NO_PLAN_SCOPE}\n`]);
  });

  test("the provider gets the model and a token getter; --model overrides", async () => {
    saveAuth(authDir, { ...SIGNED_IN, noticeShown: true });
    const r = await run();
    expect(r.code).toBe(0);
    const settings = r.settings as Extract<ProviderSettings, { provider: "chatgpt" }>;
    expect([settings.provider, settings.model]).toEqual(["chatgpt", "gpt-test"]);
    expect(await settings.getApiKey()).toBe(TOKEN);
    expect(CHATGPT_BASE_URL).toBe("https://api.openai.com/v1");
    const other = await cli(["-p", "x", "--config", configFile, "-m", "gpt-other"]);
    expect(other.settings?.model).toBe("gpt-other");
  });

  test("the plan notice is shown once", async () => {
    saveAuth(authDir, SIGNED_IN);
    const first = await run();
    expect(first.stderr).toBe(`sift: ${PLAN_NOTICE}\n`);
    expect(PLAN_NOTICE).toBe(
      "using your ChatGPT plan; usage limits apply, manage them at https://chatgpt.com/settings/usage",
    );
    expect(loadAuth(authDir)?.noticeShown).toBe(true);
    expect((await run()).stderr).toBe("");
  });

  test("interactive mode shows the notice in the transcript", async () => {
    saveAuth(authDir, SIGNED_IN);
    let seen: InteractiveOptions | undefined;
    const r = await cli(["--config", configFile], {
      stdinIsTTY: true,
      runInteractive: async (o) => {
        seen = o;
        return 0;
      },
    });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(seen?.warnings).toEqual([PLAN_NOTICE]);
  });

  test("the access token is redacted from progress and errors", async () => {
    saveAuth(authDir, { ...SIGNED_IN, noticeShown: true });
    const r = await run({
      createProvider: () =>
        new ScriptedProvider([{ error: new APIError("server", `rejected ${TOKEN}`) }]),
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toBe("sift: error: provider: rejected [redacted]\n");
  });

  test("a 401 refreshes the session and access and refresh tokens stay redacted", async () => {
    saveAuth(authDir, { ...SIGNED_IN, noticeShown: true });
    fake.token = () => tokenReply(2);
    const headers: (string | null)[] = [];
    const r = await run({
      createProvider(settings) {
        if (!("provider" in settings)) throw new Error("expected ChatGPT settings");
        return new ResponsesProvider({
          ...settings,
          baseUrl: CHATGPT_BASE_URL,
          fetch: async (_url, init) => {
            headers.push(new Headers(init.headers).get("authorization"));
            if (headers.length === 1) return json({ error: { message: "expired" } }, 401);
            return json({ error: { message: `rejected ${TOKEN}, access-2, and refresh-2` } }, 400);
          },
        });
      },
    });
    expect(headers).toEqual([`Bearer ${TOKEN}`, "Bearer access-2"]);
    expect(loadAuth(authDir)?.tokens?.refresh).toBe("refresh-2");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("rejected [redacted], [redacted], and [redacted]");
  });

  test("a sign-in that expired while running is an auth error from the provider", async () => {
    saveAuth(authDir, {
      ...SIGNED_IN,
      noticeShown: true,
      tokens: { ...(SIGNED_IN.tokens as NonNullable<AuthState["tokens"]>), expiresAt: 0 },
    });
    fake.token = () => json({ error: "invalid_grant" }, 400);
    const r = await run();
    const settings = r.settings as Extract<ProviderSettings, { provider: "chatgpt" }>;
    const err = await settings.getApiKey().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(APIError);
    expect([(err as APIError).kind, (err as APIError).message]).toEqual(["auth", SIGNED_OUT]);
  });

  test("a workspace that contains the sign-in is refused", async () => {
    saveAuth(authDir, SIGNED_IN);
    for (const cwd of [xdg, authDir, base]) {
      const r = await cli(["-p", "x", "--config", configFile], { cwd });
      expect([r.code, r.stderr]).toEqual([
        2,
        `sift: the workspace ${cwd} contains the ChatGPT sign-in (${authDir}); start sift in a project directory so its tools cannot read it\n`,
      ]);
    }
    expect(loadAuth(authDir)?.noticeShown).toBe(false);

    const dotDotXdg = path.join(root, "..cfg");
    const dotDotAuthDir = path.join(dotDotXdg, "sift");
    saveAuth(dotDotAuthDir, SIGNED_IN);
    const r = await cli(["-p", "x", "--config", configFile], {
      cwd: root,
      env: { XDG_CONFIG_HOME: dotDotXdg },
    });
    expect([r.code, r.stderr]).toEqual([
      2,
      `sift: the workspace ${root} contains the ChatGPT sign-in (${dotDotAuthDir}); start sift in a project directory so its tools cannot read it\n`,
    ]);
  });

  test("API-key mode refuses a workspace containing the auth folder, even before sign-in", async () => {
    writeFileSync(
      configFile,
      JSON.stringify({
        provider: "example",
        model: "m",
        providers: { example: { baseUrl: "https://api.example.com/v1", apiKeyEnv: "K" } },
      }),
    );
    let created = false;
    const expected = [
      2,
      `sift: the workspace ${base} contains the ChatGPT sign-in (${authDir}); start sift in a project directory so its tools cannot read it\n`,
    ];

    // Before any auth folder exists at all
    const withoutAuth = await cli(["-p", "x", "--config", configFile], {
      cwd: base,
      env: { XDG_CONFIG_HOME: xdg, K: "sk-0123456789" },
      createProvider: () => {
        created = true;
        return new ScriptedProvider([{ reply: text("nope") }]);
      },
    });
    expect([withoutAuth.code, withoutAuth.stderr]).toEqual(expected);

    // With auth.json present
    saveAuth(authDir, SIGNED_IN);
    const withAuth = await cli(["-p", "x", "--config", configFile], {
      cwd: base,
      env: { XDG_CONFIG_HOME: xdg, K: "sk-0123456789" },
      createProvider: () => {
        created = true;
        return new ScriptedProvider([{ reply: text("nope") }]);
      },
    });
    expect([withAuth.code, withAuth.stderr]).toEqual(expected);
    expect(created).toBe(false);
    expect(loadAuth(authDir)?.noticeShown).toBe(false);
  });

  test("API-key mode redacts saved ChatGPT tokens in a project workspace", async () => {
    saveAuth(authDir, SIGNED_IN);
    writeFileSync(
      configFile,
      JSON.stringify({
        provider: "example",
        model: "m",
        providers: { example: { baseUrl: "https://api.example.com/v1", apiKeyEnv: "K" } },
      }),
    );
    const r = await cli(["-p", "x", "--config", configFile], {
      cwd: root,
      env: { XDG_CONFIG_HOME: xdg, K: "sk-0123456789" },
      createProvider: () => new ScriptedProvider([{ reply: text(`${TOKEN} refresh-0`) }]),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("[redacted] [redacted]\n");
    expect(loadAuth(authDir)?.noticeShown).toBe(false);
  });
});

describe("sift login and logout", () => {
  function approve(): CliOptions["auth"] {
    let authorize: URL | undefined;
    fake.token = async () =>
      tokenReply(1, {
        id_token: await fake.idToken({
          nonce: authorize?.searchParams.get("nonce"),
          exp: Date.now() / 1000 + 600,
        }),
      });
    return {
      client: fake.client({ now: Date.now }),
      port: 0,
      openBrowser: async (raw) => {
        authorize = new URL(raw);
        await fetch(
          `${authorize.searchParams.get("redirect_uri")}?${new URLSearchParams({
            code: "c",
            state: authorize.searchParams.get("state") ?? "",
            client_id: ISSUED_ID,
          })}`,
        );
      },
    };
  }

  test("login prints the URL and the account, and saves the session", async () => {
    const r = await cli(["login"], { auth: approve() });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    const lines = r.stderr.trimEnd().split("\n");
    expect(lines[0]).toBe(
      "Opening your browser to sign in with ChatGPT. If it does not open, visit:",
    );
    expect(lines[1]).toStartWith(`${fake.issuer}/authorize?`);
    expect(lines[2]).toBe("sift: signed in to ChatGPT as dev@example.com");
    expect(lines[3]).toContain(path.join(authDir, "config.json"));
    expect(lines[4]).toContain('{ "provider": "chatgpt", "model": "<model>" }');
    expect(loadAuth(authDir)?.tokens?.access).toBe("access-1");
    expect(r.signals.count()).toBe(0);
  });

  test("login warns about API charges and preserves an existing API-key config", async () => {
    saveAuth(authDir, SIGNED_IN);
    const file = path.join(authDir, "config.json");
    const config = JSON.stringify({
      provider: "example",
      model: "m",
      providers: { example: { baseUrl: "https://api.example.com/v1", apiKeyEnv: "K" } },
    });
    writeFileSync(file, config);
    const r = await cli(["login"], { auth: approve() });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("still uses an API key. API charges may apply.");
    expect(r.stderr).toContain(file);
    expect(r.stderr).toContain('"provider": "chatgpt"');
    expect(await Bun.file(file).text()).toBe(config);
  });

  test("login confirms when the default config already uses ChatGPT", async () => {
    saveAuth(authDir, SIGNED_IN);
    writeFileSync(path.join(authDir, "config.json"), await Bun.file(configFile).text());
    const r = await cli(["login"], { auth: approve() });
    expect(r.code).toBe(0);
    expect(r.stderr).toEndWith("sift: your default config uses your ChatGPT plan\n");
  });

  test("a login without plan usage exits 1", async () => {
    const auth = approve();
    const original = fake.token;
    fake.token = async (req, form) => {
      const res = await original(req, form);
      return json({ ...((await res.json()) as Record<string, unknown>), scope: "openid" });
    };
    const r = await cli(["login"], { auth });
    expect(r.code).toBe(1);
    expect(r.stderr).toEndWith(
      "sift: signed in as dev@example.com, but ChatGPT plan usage was not granted; run sift login again and allow it\n",
    );
  });

  test("a cancelled login exits 1 with the reason", async () => {
    const r = await cli(["login"], {
      auth: {
        client: fake.client({ now: Date.now }),
        port: 0,
        openBrowser: async (raw) => {
          const url = new URL(raw);
          await fetch(
            `${url.searchParams.get("redirect_uri")}?${new URLSearchParams({
              error: "access_denied",
              state: url.searchParams.get("state") ?? "",
            })}`,
          );
        },
      },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toEndWith("sift: sign-in was cancelled in the browser\n");
  });

  test("logout reports each outcome", async () => {
    expect((await cli(["logout"])).stderr).toBe("sift: not signed in to ChatGPT\n");

    saveAuth(authDir, SIGNED_IN);
    const ok = await cli(["logout"]);
    expect([ok.code, ok.stderr]).toEqual([0, "sift: signed out of ChatGPT\n"]);
    expect(loadAuth(authDir)?.tokens).toBeUndefined();

    saveAuth(authDir, SIGNED_IN);
    fake.revoke = () => json({ error: "unsupported_token_type" }, 400);
    const unconfirmed = await cli(["logout"]);
    expect([unconfirmed.code, unconfirmed.stderr]).toEqual([
      0,
      "sift: signed out locally, but revoking the sign-in could not be confirmed; disconnect Sift in ChatGPT Settings\n",
    ]);
  });

  test("an unreadable sign-in file is reported", async () => {
    saveAuth(authDir, SIGNED_IN);
    const file = path.join(authDir, "auth.json");
    const { chmodSync } = await import("node:fs");
    chmodSync(file, 0o644);
    const r = await cli(["logout"]);
    expect([r.code, r.stderr]).toEqual([
      1,
      `sift: ${file} is readable by other users; run: chmod 600 ${file}\n`,
    ]);
  });

  test("login and logout refuse Windows before starting a server or creating auth.json", async () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    let opened = false;
    try {
      const loginRes = await cli(["login"], {
        auth: {
          client: fake.client({ now: Date.now }),
          port: 0,
          openBrowser: () => {
            opened = true;
          },
        },
      });
      const logoutRes = await cli(["logout"]);
      expect([loginRes.code, loginRes.stderr]).toEqual([
        1,
        "sift: ChatGPT sign-in is unavailable on Windows\n",
      ]);
      expect([logoutRes.code, logoutRes.stderr]).toEqual([
        1,
        "sift: ChatGPT sign-in is unavailable on Windows\n",
      ]);
      expect(opened).toBe(false);
      expect(loadAuth(authDir)).toBeUndefined();
    } finally {
      if (original) Object.defineProperty(process, "platform", original);
    }
  });
});

test("availability and discovery leave the plan notice for the first activation", async () => {
  saveAuth(authDir, SIGNED_IN);
  const entry = { baseUrl: "https://example.test", apiKeyEnv: "EXAMPLE_KEY" };
  const providers = new ProviderSet(
    {
      provider: "example",
      model: "m",
      contextFile: true,
      maxTurns: 10,
      maxRunTokens: 1000,
      providers: { example: entry, missing: { ...entry, apiKeyEnv: "OTHER_KEY" } },
    },
    {
      root,
      configPath: configFile,
      env: { XDG_CONFIG_HOME: xdg, EXAMPLE_KEY: "test-credential" },
      client: fake.client({ now: Date.now }),
      out: new Output(new MemoryStream(), new MemoryStream()),
      fetch: async (url, init) => {
        expect(url).toBe("https://api.openai.com/v1/models");
        expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
        return Response.json({
          models: [
            { slug: "gpt-test", visibility: "list" },
            { slug: "gpt-test", visibility: "list" },
            { slug: "text-embedding-3-small", visibility: "list" },
          ],
        });
      },
    },
  );
  expect(providers.list()).toEqual([
    { name: "example", ready: true },
    {
      name: "missing",
      ready: false,
      reason: expect.stringContaining("OTHER_KEY is not set") as string,
    },
    { name: "chatgpt", ready: true },
  ]);
  expect(providers.metadata("chatgpt", "gpt-5.4").contextWindow).toBeUndefined();
  expect(await providers.listModels("chatgpt", new AbortController().signal)).toEqual([
    { id: "gpt-test" },
  ]);
  expect(loadAuth(authDir)?.noticeShown).toBe(false);
  expect(await providers.activate("chatgpt")).toBe(PLAN_NOTICE);
  expect(await providers.activate("chatgpt")).toBeUndefined();
});

test("an inaccessible auth path only disables ChatGPT", () => {
  // A file in place of a parent reliably produces ENOTDIR even as root.
  writeFileSync(xdg, "blocked");
  const set = new ProviderSet(
    {
      provider: "example",
      model: "m",
      contextFile: true,
      maxTurns: 10,
      maxRunTokens: 1000,
      providers: { example: { apiKeyEnv: "K", baseUrl: "https://example.test" } },
    },
    {
      configPath: configFile,
      root,
      env: { XDG_CONFIG_HOME: xdg, K: "test-credential" },
      out: new Output(new MemoryStream(), new MemoryStream()),
    },
  );
  expect(set.list()).toEqual([
    { name: "example", ready: true },
    { name: "chatgpt", ready: false, reason: expect.stringContaining("ENOTDIR") as string },
  ]);
});
