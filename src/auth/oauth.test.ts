import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import path from "node:path";
import { DYNAMIC_CLIENT_ID, SCOPES } from "./client";
import { type FakeAuth, fakeAuth, ISSUED_ID, json, NOW, tempDir, tokenReply } from "./fake_auth";
import { withFileLock } from "./lock";
import {
  CALLBACK_PATH,
  DEFAULT_CALLBACK_PORT,
  LOGIN_TIMEOUT_MS,
  type LoginOptions,
  login,
  logout,
  REVOKE_ATTEMPTS,
} from "./oauth";
import { type AuthState, LOCK_FILE, loadAuth, saveAuth } from "./store";

let fake: FakeAuth;
beforeEach(async () => {
  fake = await fakeAuth();
});
afterEach(() => fake.stop());

type Visit = (
  authorize: URL,
  callback: (params: Record<string, string>) => Promise<Response>,
) => Promise<void>;

interface Attempt {
  readonly printed: string[];
  readonly urls: URL[];
  readonly pages: Response[];
}

function browser(visit: Visit, attempt: Attempt): LoginOptions["openBrowser"] {
  return async (raw) => {
    const url = new URL(raw);
    attempt.urls.push(url);
    const redirect = url.searchParams.get("redirect_uri") ?? "";
    await visit(url, async (params) => {
      const res = await fetch(`${redirect}?${new URLSearchParams(params)}`);
      attempt.pages.push(res);
      return res;
    });
  };
}

function approve(clientId: string | null = ISSUED_ID): Visit {
  return async (url, callback) => {
    await callback({
      code: "code-1",
      scope: SCOPES,
      state: url.searchParams.get("state") ?? "",
      ...(clientId !== null ? { client_id: clientId } : {}),
    });
  };
}

async function signIn(dir: string, visit: Visit, extra: Partial<LoginOptions> = {}) {
  const attempt: Attempt = { printed: [], urls: [], pages: [] };
  const result = login({
    dir,
    client: fake.client(),
    print: (line) => attempt.printed.push(line),
    openBrowser: browser(visit, attempt),
    port: 0,
    ...extra,
  });
  return { attempt, result };
}

function exchangeWith(nonceFrom: () => URL | undefined, extra: Record<string, unknown> = {}) {
  fake.token = async () =>
    tokenReply(1, {
      id_token: await fake.idToken({ nonce: nonceFrom()?.searchParams.get("nonce") }),
      ...extra,
    });
}

test("without a browser hook, login tries the system opener and keeps the manual link usable", async () => {
  const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
    throw new Error("no browser installed");
  });
  const link = Promise.withResolvers<string>();
  try {
    const result = login({
      dir: tempDir(),
      client: fake.client(),
      port: 0,
      print(line) {
        if (line.startsWith(fake.issuer)) link.resolve(line);
      },
    });
    const url = new URL(await link.promise);
    exchangeWith(() => url);
    await approve()(url, (params) =>
      fetch(`${url.searchParams.get("redirect_uri")}?${new URLSearchParams(params)}`),
    );
    expect((await result).planUsage).toBe(true);
    expect(spawn).toHaveBeenCalledWith(
      [process.platform === "darwin" ? "open" : "xdg-open", url.href],
      expect.anything(),
    );
  } finally {
    spawn.mockRestore();
  }
});

describe("constants", () => {
  test("callback, port, timeout and revoke attempts", () => {
    expect([CALLBACK_PATH, DEFAULT_CALLBACK_PORT, LOGIN_TIMEOUT_MS, REVOKE_ATTEMPTS]).toEqual([
      "/auth/callback",
      1455,
      300_000,
      3,
    ]);
  });
});

describe("first sign-in", () => {
  test("registers Sift, exchanges the code and saves the session", async () => {
    const dir = tempDir();
    const { attempt, result } = await signIn(dir, approve());
    exchangeWith(() => attempt.urls[0]);
    expect(await result).toEqual({ email: "dev@example.com", planUsage: true });

    const url = attempt.urls[0] as URL;
    const params = Object.fromEntries(url.searchParams);
    const state = loadAuth(dir) as AuthState;
    expect(url.origin + url.pathname).toBe(`${fake.issuer}/authorize`);
    expect(Object.keys(params)).toEqual([
      "client_id",
      "agent_name_hint",
      "ext_agent_host_id",
      "response_type",
      "redirect_uri",
      "scope",
      "resource",
      "state",
      "nonce",
      "code_challenge_method",
      "code_challenge",
    ]);
    expect(params).toMatchObject({
      client_id: DYNAMIC_CLIENT_ID,
      agent_name_hint: "Sift",
      ext_agent_host_id: state.hostId,
      response_type: "code",
      scope: SCOPES,
      resource: "https://api.openai.com/v1",
      code_challenge_method: "S256",
    });
    expect(params.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    expect(params.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(params.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(params.state).not.toBe(params.nonce);

    const exchange = fake.requests.find((r) => r.path === "/token")?.form as URLSearchParams;
    const form = Object.fromEntries(exchange);
    expect(Object.keys(form)).toEqual([
      "grant_type",
      "client_id",
      "code",
      "code_verifier",
      "redirect_uri",
      "resource",
    ]);
    expect(form).toMatchObject({
      grant_type: "authorization_code",
      client_id: ISSUED_ID,
      code: "code-1",
      redirect_uri: params.redirect_uri,
      resource: "https://api.openai.com/v1",
    });
    const digest = new Bun.CryptoHasher("sha256").update(form.code_verifier ?? "").digest();
    expect(Buffer.from(digest).toString("base64url")).toBe(params.code_challenge ?? "");

    expect(state).toEqual({
      version: 1,
      hostId: state.hostId,
      clientId: ISSUED_ID,
      account: { sub: "user-1", email: "dev@example.com" },
      tokens: {
        access: "access-1",
        refresh: "refresh-1",
        expiresAt: NOW + 3_600_000,
        scope: SCOPES,
      },
      noticeShown: false,
    });
    expect(attempt.printed).toEqual([
      "Opening your browser to sign in with ChatGPT. If it does not open, visit:",
      url.href,
    ]);
    const page = attempt.pages[0] as Response;
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await page.text()).toBe(
      "<!doctype html><title>Sift</title><p>Signed in. You can close this tab.</p>",
    );
  });

  test("a callback without an issued client id is refused", async () => {
    for (const id of [null, DYNAMIC_CLIENT_ID]) {
      const dir = tempDir();
      const { result } = await signIn(dir, approve(id));
      await expect(result).rejects.toThrow(
        "the sign-in did not register Sift (no client id was issued); run `sift login` again",
      );
      expect(loadAuth(dir)?.clientId).toBeUndefined();
    }
  });

  test("the issued id and host id are kept even if the exchange fails", async () => {
    const dir = tempDir();
    fake.token = () => json({ error: "invalid_grant" }, 400);
    const { result } = await signIn(dir, approve());
    await expect(result).rejects.toThrow("the sign-in code was rejected; run `sift login` again");
    const state = loadAuth(dir) as AuthState;
    expect(state.clientId).toBe(ISSUED_ID);
    expect(state.tokens).toBeUndefined();
  });

  test("other exchange failures name the error", async () => {
    const dir = tempDir();
    fake.token = () => json({ error: "server_error" }, 500);
    const { result } = await signIn(dir, approve());
    await expect(result).rejects.toThrow("the sign-in token exchange failed: server_error");
  });

  test("an exchange reply without an ID token is refused", async () => {
    const dir = tempDir();
    fake.token = () => tokenReply(1);
    const { result } = await signIn(dir, approve());
    await expect(result).rejects.toThrow("the sign-in token exchange failed: HTTP 200");
  });

  test("an ID token with the wrong nonce is refused and nothing is saved", async () => {
    const dir = tempDir();
    fake.token = async () => tokenReply(1, { id_token: await fake.idToken({ nonce: "other" }) });
    const { result } = await signIn(dir, approve());
    await expect(result).rejects.toThrow("the sign-in returned an invalid ID token: wrong nonce");
    expect(loadAuth(dir)?.tokens).toBeUndefined();
  });

  test("a grant without plan usage is saved but reported", async () => {
    const dir = tempDir();
    const { attempt, result } = await signIn(dir, approve());
    exchangeWith(() => attempt.urls[0], { scope: "openid profile email offline_access" });
    expect(await result).toEqual({ email: "dev@example.com", planUsage: false });
    expect(loadAuth(dir)?.tokens?.scope).toBe("openid profile email offline_access");
  });

  test("a reply without a scope means the requested scopes", async () => {
    const dir = tempDir();
    const { attempt, result } = await signIn(dir, approve());
    exchangeWith(() => attempt.urls[0], { scope: undefined });
    expect((await result).planUsage).toBe(true);
    expect(loadAuth(dir)?.tokens?.scope).toBe(SCOPES);
  });
});

describe("returning sign-in", () => {
  test("uses the issued id and the saved email, without a name hint", async () => {
    const dir = tempDir();
    saveAuth(dir, {
      version: 1,
      hostId: "urn:uuid:11111111-1111-4111-8111-111111111111",
      clientId: ISSUED_ID,
      account: { sub: "user-1", email: "dev@example.com" },
      noticeShown: true,
    });
    const { attempt, result } = await signIn(dir, approve(null));
    exchangeWith(() => attempt.urls[0]);
    await result;
    const params = Object.fromEntries(attempt.urls[0]?.searchParams ?? []);
    expect(params.client_id).toBe(ISSUED_ID);
    expect(params.ext_agent_host_id).toBe("urn:uuid:11111111-1111-4111-8111-111111111111");
    expect(params.login_hint).toBe("dev@example.com");
    expect("agent_name_hint" in params).toBe(false);
    expect(loadAuth(dir)?.noticeShown).toBe(true);
  });

  test("a callback naming a different client id is refused", async () => {
    const dir = tempDir();
    saveAuth(dir, { version: 1, hostId: "urn:uuid:x", clientId: ISSUED_ID, noticeShown: false });
    const { result } = await signIn(dir, approve("oaiapp_other"));
    await expect(result).rejects.toThrow("the sign-in callback named a different client id");
  });
});

describe("callback listener", () => {
  test("a forged access_denied with the wrong state is ignored", async () => {
    const dir = tempDir();
    const statuses: number[] = [];
    const { attempt, result } = await signIn(dir, async (url, callback) => {
      statuses.push((await callback({ error: "access_denied", state: "forged" })).status);
      statuses.push((await callback({ code: "x" })).status);
      await approve()(url, callback);
    });
    exchangeWith(() => attempt.urls[0]);
    expect((await result).planUsage).toBe(true);
    expect(statuses).toEqual([400, 400]);
  });

  test("a real access_denied stops the sign-in", async () => {
    const { result } = await signIn(tempDir(), async (url, callback) => {
      await callback({ error: "access_denied", state: url.searchParams.get("state") ?? "" });
    });
    await expect(result).rejects.toThrow("sign-in was cancelled in the browser");
  });

  test("another error is named", async () => {
    const { result } = await signIn(tempDir(), async (url, callback) => {
      await callback({ error: "server_error", state: url.searchParams.get("state") ?? "" });
    });
    await expect(result).rejects.toThrow("sign-in failed: server_error");
  });

  test("a callback without a code is refused", async () => {
    const { result } = await signIn(tempDir(), async (url, callback) => {
      await callback({ state: url.searchParams.get("state") ?? "", client_id: ISSUED_ID });
    });
    await expect(result).rejects.toThrow("the sign-in callback had no code");
  });

  test("only GET on the callback path is served; a second valid callback is refused", async () => {
    let extra: number[] = [];
    const { attempt, result } = await signIn(tempDir(), async (url, callback) => {
      const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
      const other = await fetch(`${redirect.origin}/other`);
      const post = await fetch(redirect, { method: "POST" });
      await approve()(url, callback);
      const again = await callback({
        code: "code-2",
        state: url.searchParams.get("state") ?? "",
        client_id: ISSUED_ID,
      });
      extra = [other.status, post.status, again.status];
    });
    exchangeWith(() => attempt.urls[0]);
    await result;
    expect(extra).toEqual([404, 404, 400]);
    expect(fake.requests.filter((r) => r.path === "/token")).toHaveLength(1);
  });

  test("the failure page never echoes the query", async () => {
    const { attempt, result } = await signIn(tempDir(), async (url, callback) => {
      await callback({
        error: "<script>x</script>",
        state: url.searchParams.get("state") ?? "",
      });
    });
    await expect(result).rejects.toThrow();
    const body = await attempt.pages[0]?.text();
    expect(body).toBe(
      "<!doctype html><title>Sift</title><p>Sign-in failed. Check your terminal.</p>",
    );
  });

  test("a browser that never returns times out and frees the port", async () => {
    const { attempt, result } = await signIn(tempDir(), async () => {}, { timeoutMs: 100 });
    await expect(result).rejects.toThrow("timed out waiting for the browser sign-in");
    const redirect = attempt.urls[0]?.searchParams.get("redirect_uri") ?? "";
    await expect(fetch(redirect)).rejects.toThrow();
  });

  test("an abort stops waiting with the reason", async () => {
    const ctrl = new AbortController();
    const reason = new Error("interrupted");
    const { result } = await signIn(tempDir(), async () => {}, { signal: ctrl.signal });
    await Bun.sleep(20);
    ctrl.abort(reason);
    await expect(result).rejects.toBe(reason);
  });

  test("an already-aborted signal stops immediately with the reason", async () => {
    const ctrl = new AbortController();
    const reason = new Error("already-aborted");
    ctrl.abort(reason);
    const { attempt, result } = await signIn(tempDir(), async () => {}, {
      signal: ctrl.signal,
      timeoutMs: 5_000,
    });
    await expect(result).rejects.toBe(reason);
    expect(attempt.urls).toHaveLength(0);
  });

  test("an abort while another process holds the lock stops saving", async () => {
    const dir = tempDir();
    saveAuth(dir, { version: 1, hostId: "urn:uuid:x", clientId: ISSUED_ID, noticeShown: false });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = withFileLock(path.join(dir, LOCK_FILE), () => held);
    const ctrl = new AbortController();
    const reason = new Error("interrupted");
    const { attempt, result } = await signIn(dir, approve(ISSUED_ID), {
      signal: ctrl.signal,
      timeoutMs: 5_000,
    });
    exchangeWith(() => attempt.urls[0]);
    setTimeout(() => ctrl.abort(reason), 50);
    await expect(result).rejects.toBe(reason);
    release();
    await holder;
    expect(loadAuth(dir)?.tokens).toBeUndefined();
  });

  test("a busy preferred port falls back to a free one", async () => {
    const busy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    try {
      const { attempt, result } = await signIn(tempDir(), approve(), { port: busy.port });
      exchangeWith(() => attempt.urls[0]);
      await result;
      const redirect = new URL(attempt.urls[0]?.searchParams.get("redirect_uri") ?? "");
      expect(redirect.port).not.toBe(String(busy.port));
    } finally {
      void busy.stop(true);
    }
  });

  test("a browser that fails to open still prints the URL and waits", async () => {
    const dir = tempDir();
    const printed: string[] = [];
    const client = fake.client();
    let authorize: URL | undefined;
    const result = login({
      dir,
      client,
      print: (line) => printed.push(line),
      openBrowser: (raw) => {
        authorize = new URL(raw);
        throw new Error("no display");
      },
      port: 0,
    });
    exchangeWith(() => authorize);
    await Bun.sleep(20);
    const url = authorize as URL;
    await fetch(
      `${url.searchParams.get("redirect_uri")}?${new URLSearchParams({
        code: "c",
        state: url.searchParams.get("state") ?? "",
        client_id: ISSUED_ID,
      })}`,
    );
    expect((await result).planUsage).toBe(true);
    expect(printed[1]).toBe(url.href);
  });
});

describe("logout", () => {
  const SIGNED_IN: AuthState = {
    version: 1,
    hostId: "urn:uuid:x",
    clientId: ISSUED_ID,
    account: { sub: "user-1", email: "dev@example.com" },
    tokens: { access: "access-1", refresh: "refresh-1", expiresAt: NOW, scope: SCOPES },
    noticeShown: true,
  };

  function signedIn(): string {
    const dir = tempDir();
    saveAuth(dir, SIGNED_IN);
    return dir;
  }

  function out(dir: string, sleeps: number[] = []) {
    return logout({ dir, client: fake.client(), sleep: async (ms) => void sleeps.push(ms) });
  }

  test("revokes the refresh token and keeps the client and host ids", async () => {
    const dir = signedIn();
    expect(await out(dir)).toEqual({ wasSignedIn: true, revoked: true });
    const revoke = fake.requests.find((r) => r.path === "/revoke")?.form as URLSearchParams;
    expect(Object.fromEntries(revoke)).toEqual({
      token: "refresh-1",
      token_type_hint: "refresh_token",
      client_id: ISSUED_ID,
    });
    const { tokens: _, ...rest } = SIGNED_IN;
    expect(loadAuth(dir)).toEqual(rest);
  });

  test("5xx is retried with backoff", async () => {
    const dir = signedIn();
    let n = 0;
    fake.revoke = () => new Response("", { status: ++n < 3 ? 503 : 200 });
    const sleeps: number[] = [];
    expect(await out(dir, sleeps)).toEqual({ wasSignedIn: true, revoked: true });
    expect(sleeps).toEqual([500, 1000]);
  });

  test("persistent failure still clears the local session", async () => {
    const dir = signedIn();
    fake.revoke = () => new Response("", { status: 502 });
    const sleeps: number[] = [];
    expect(await out(dir, sleeps)).toEqual({ wasSignedIn: true, revoked: false });
    expect(fake.requests.filter((r) => r.path === "/revoke")).toHaveLength(3);
    expect(loadAuth(dir)?.tokens).toBeUndefined();
  });

  test("a 4xx is not retried", async () => {
    const dir = signedIn();
    fake.revoke = () => json({ error: "unsupported_token_type" }, 400);
    expect(await out(dir)).toEqual({ wasSignedIn: true, revoked: false });
    expect(fake.requests.filter((r) => r.path === "/revoke")).toHaveLength(1);
  });

  test("an unreachable server still clears the local session", async () => {
    const dir = signedIn();
    fake.stop();
    expect(await out(dir)).toEqual({ wasSignedIn: true, revoked: false });
    expect(loadAuth(dir)?.tokens).toBeUndefined();
  });

  test("signing out when not signed in does nothing", async () => {
    expect(await out(tempDir())).toEqual({ wasSignedIn: false, revoked: false });
    const dir = tempDir();
    const { tokens: _, ...rest } = SIGNED_IN;
    saveAuth(dir, rest);
    expect(await out(dir)).toEqual({ wasSignedIn: false, revoked: false });
    expect(fake.requests).toHaveLength(0);
  });

  test("an abort while another process holds the lock stops waiting", async () => {
    const dir = signedIn();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = withFileLock(path.join(dir, LOCK_FILE), () => held);
    const ctrl = new AbortController();
    const reason = new Error("interrupted");
    const pending = logout({ dir, client: fake.client(), signal: ctrl.signal });
    setTimeout(() => ctrl.abort(reason), 20);
    await expect(pending).rejects.toBe(reason);
    release();
    await holder;
    expect(fake.requests).toHaveLength(0);
    expect(loadAuth(dir)?.tokens).toEqual(SIGNED_IN.tokens);
  });

  test("releases the lock before revoking so another process is not blocked", async () => {
    const dir = signedIn();
    const revokeStarted = Promise.withResolvers<void>();
    const finishRevoke = Promise.withResolvers<Response>();
    fake.revoke = () => {
      revokeStarted.resolve();
      return finishRevoke.promise;
    };

    const pending = out(dir);
    await revokeStarted.promise;

    // Local tokens are already stripped and the lock is free while revoke is in flight.
    expect(loadAuth(dir)?.tokens).toBeUndefined();
    expect(
      await withFileLock(path.join(dir, LOCK_FILE), async () => "acquired", { timeoutMs: 200 }),
    ).toBe("acquired");

    finishRevoke.resolve(json({ error: "unsupported_token_type" }, 400));
    expect(await pending).toEqual({ wasSignedIn: true, revoked: false });
  });
});
