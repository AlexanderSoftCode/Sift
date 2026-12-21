import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { SCOPES } from "./client";
import { type FakeAuth, fakeAuth, ISSUED_ID, json, NOW, tempDir, tokenReply } from "./fake_auth";
import { withFileLock } from "./lock";
import { type AuthState, LOCK_FILE, loadAuth, saveAuth } from "./store";
import {
  ChatGPTSession,
  claimPlanNotice,
  NO_PLAN_SCOPE,
  NOT_SIGNED_IN,
  REFRESH_MARGIN_MS,
  SIGNED_OUT,
  TERMINAL_REFRESH_ERRORS,
} from "./session";

let fake: FakeAuth;
let now = NOW;
beforeEach(async () => {
  fake = await fakeAuth();
  now = NOW;
});
afterEach(() => fake.stop());

const STATE: AuthState = {
  version: 1,
  hostId: "urn:uuid:x",
  clientId: ISSUED_ID,
  account: { sub: "user-1" },
  tokens: { access: "access-0", refresh: "refresh-0", expiresAt: NOW + 3_600_000, scope: SCOPES },
  noticeShown: true,
};

function setup(state: AuthState | null = STATE) {
  const dir = tempDir();
  if (state) saveAuth(dir, state);
  const session = () =>
    new ChatGPTSession({
      dir,
      client: fake.client({ now: () => now }),
      lock: { pollMs: 5, timeoutMs: 2000 },
    });
  return { dir, session };
}

function refreshes() {
  return fake.requests.filter((r) => r.path === "/token");
}

let issued = 0;
function rotating(delayMs = 0) {
  issued = 0;
  const used = new Set<string>();
  fake.token = async (_req, form) => {
    const token = form.get("refresh_token") ?? "";
    if (used.has(token)) return json({ error: "refresh_token_reused" }, 400);
    used.add(token);
    await Bun.sleep(delayMs);
    return tokenReply(++issued);
  };
}

describe("constants", () => {
  test("margin, terminal errors and messages", () => {
    expect(REFRESH_MARGIN_MS).toBe(300_000);
    expect([...TERMINAL_REFRESH_ERRORS]).toEqual([
      "invalid_grant",
      "invalid_refresh_token",
      "token_expired",
      "refresh_token_expired",
      "refresh_token_invalidated",
      "refresh_token_reused",
    ]);
    expect(NOT_SIGNED_IN).toBe("not signed in to ChatGPT; run `sift login`");
    expect(SIGNED_OUT).toBe("your ChatGPT sign-in has expired or was revoked; run `sift login`");
    expect(NO_PLAN_SCOPE).toBe(
      "your ChatGPT sign-in did not grant plan usage; run `sift login` again and allow it",
    );
  });
});

describe("getAccessToken", () => {
  test("a fresh token is returned without a request", async () => {
    const { session } = setup();
    expect(await session().getAccessToken()).toBe("access-0");
    expect(fake.requests).toHaveLength(0);
  });

  test("a token inside the margin is refreshed and the rotation saved", async () => {
    const { dir, session } = setup();
    rotating();
    now = NOW + 3_600_000 - REFRESH_MARGIN_MS;
    expect(await session().getAccessToken()).toBe("access-1");
    expect(Object.fromEntries(refreshes()[0]?.form ?? [])).toEqual({
      grant_type: "refresh_token",
      client_id: ISSUED_ID,
      refresh_token: "refresh-0",
      resource: "https://api.openai.com/v1",
    });
    expect(loadAuth(dir)?.tokens).toEqual({
      access: "access-1",
      refresh: "refresh-1",
      expiresAt: now + 3_600_000,
      scope: SCOPES,
    });
  });

  test("just outside the margin is still fresh", async () => {
    const { session } = setup();
    now = NOW + 3_600_000 - REFRESH_MARGIN_MS - 1;
    expect(await session().getAccessToken()).toBe("access-0");
  });

  test("a reply without a new refresh token or scope keeps the old ones", async () => {
    const { dir, session } = setup();
    fake.token = () => json({ access_token: "access-9", expires_in: 60 });
    now = NOW + 3_600_000;
    expect(await session().getAccessToken()).toBe("access-9");
    expect(loadAuth(dir)?.tokens).toEqual({
      access: "access-9",
      refresh: "refresh-0",
      expiresAt: now + 60_000,
      scope: SCOPES,
    });
  });

  test("force refreshes a fresh token once", async () => {
    const { session } = setup();
    rotating();
    const s = session();
    expect(await s.getAccessToken({ force: true })).toBe("access-1");
    expect(await s.getAccessToken()).toBe("access-1");
    expect(refreshes()).toHaveLength(1);
  });

  test("force after another session already refreshed reuses its token", async () => {
    const { session } = setup();
    rotating();
    const a = session();
    const b = session();
    expect(await a.getAccessToken()).toBe("access-0");
    expect(await b.getAccessToken({ force: true })).toBe("access-1");
    expect(await a.getAccessToken({ force: true })).toBe("access-1");
    expect(refreshes()).toHaveLength(1);
  });

  test("concurrent calls in one session share one refresh", async () => {
    const { session } = setup();
    rotating(30);
    now = NOW + 3_600_000;
    const s = session();
    expect(await Promise.all([s.getAccessToken(), s.getAccessToken(), s.getAccessToken()])).toEqual(
      ["access-1", "access-1", "access-1"],
    );
    expect(refreshes()).toHaveLength(1);
  });

  test("separate sessions coordinate through the lock file", async () => {
    const { session } = setup();
    rotating(50);
    now = NOW + 3_600_000;
    const results = await Promise.all(
      [session(), session(), session()].map((s) => s.getAccessToken()),
    );
    expect(results).toEqual(["access-1", "access-1", "access-1"]);
    expect(refreshes()).toHaveLength(1);
  });

  test("an abort while another process holds the lock stops waiting without a refresh", async () => {
    const { dir, session } = setup();
    rotating();
    now = NOW + 3_600_000;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = withFileLock(path.join(dir, LOCK_FILE), () => held);
    const ctrl = new AbortController();
    const reason = new Error("user");
    const pending = session().getAccessToken({ signal: ctrl.signal });
    setTimeout(() => ctrl.abort(reason), 20);
    await expect(pending).rejects.toBe(reason);
    release();
    await holder;
    expect(refreshes()).toHaveLength(0);
    expect(loadAuth(dir)?.tokens?.refresh).toBe("refresh-0");
  });

  test("an abort during the refresh request still saves the rotated tokens", async () => {
    const { dir, session } = setup();
    rotating(50);
    now = NOW + 3_600_000;
    const ctrl = new AbortController();
    const pending = session().getAccessToken({ signal: ctrl.signal });
    setTimeout(() => ctrl.abort(new Error("user")), 20);
    expect(await pending).toBe("access-1");
    expect(loadAuth(dir)?.tokens?.refresh).toBe("refresh-1");
    expect(await session().getAccessToken()).toBe("access-1");
    expect(refreshes()).toHaveLength(1);
  });

  test.each([...TERMINAL_REFRESH_ERRORS])("%s signs out but keeps the client id", async (error) => {
    const { dir, session } = setup();
    fake.token = () => json({ error }, 400);
    now = NOW + 3_600_000;
    await expect(session().getAccessToken()).rejects.toThrow(SIGNED_OUT);
    const { tokens: _, ...rest } = STATE;
    expect(loadAuth(dir)).toEqual(rest);
    await expect(session().getAccessToken()).rejects.toThrow(NOT_SIGNED_IN);
  });

  test("a server error keeps the session", async () => {
    const { dir, session } = setup();
    fake.token = () => json({ error: "server_error" }, 500);
    now = NOW + 3_600_000;
    await expect(session().getAccessToken()).rejects.toThrow(
      "could not refresh the ChatGPT sign-in: server_error",
    );
    fake.token = () => new Response("bad gateway", { status: 502 });
    await expect(session().getAccessToken()).rejects.toThrow(
      "could not refresh the ChatGPT sign-in: HTTP 502",
    );
    expect(loadAuth(dir)).toEqual(STATE);
  });

  test("an unreachable server keeps the session", async () => {
    const { dir, session } = setup();
    now = NOW + 3_600_000;
    fake.stop();
    await expect(session().getAccessToken()).rejects.toThrow(`could not reach ${fake.issuer}`);
    expect(loadAuth(dir)).toEqual(STATE);
  });

  test("not signed in", async () => {
    await expect(setup(null).session().getAccessToken()).rejects.toThrow(NOT_SIGNED_IN);
    const { tokens: _, ...rest } = STATE;
    await expect(setup(rest).session().getAccessToken()).rejects.toThrow(NOT_SIGNED_IN);
    const { clientId: __, ...noClient } = STATE;
    await expect(setup(noClient).session().getAccessToken()).rejects.toThrow(NOT_SIGNED_IN);
  });

  test("a stored grant without plan usage is refused without a request", async () => {
    const { session } = setup({
      ...STATE,
      tokens: { ...(STATE.tokens as NonNullable<AuthState["tokens"]>), scope: "openid" },
    });
    await expect(session().getAccessToken()).rejects.toThrow(NO_PLAN_SCOPE);
    expect(fake.requests).toHaveLength(0);
  });

  test("a refresh that drops plan usage is saved and refused", async () => {
    const { dir, session } = setup();
    fake.token = () => tokenReply(1, { scope: "openid offline_access" });
    now = NOW + 3_600_000;
    await expect(session().getAccessToken()).rejects.toThrow(NO_PLAN_SCOPE);
    expect(loadAuth(dir)?.tokens?.refresh).toBe("refresh-1");
  });

  test("tokens never appear in errors", async () => {
    const { session } = setup();
    fake.token = () => json({ error: "refresh_token_reused" }, 400);
    now = NOW + 3_600_000;
    const err = await session()
      .getAccessToken()
      .catch((e: Error) => e);
    expect(String((err as Error).message)).not.toContain("refresh-0");
    expect(String((err as Error).message)).not.toContain("access-0");
  });

  test("onTokens reports rotated tokens both on refresh and when reused from another session", async () => {
    const { dir } = setup();
    rotating();
    const seenA: string[] = [];
    const seenB: string[] = [];
    const a = new ChatGPTSession({
      dir,
      client: fake.client({ now: () => now }),
      lock: { pollMs: 5, timeoutMs: 2000 },
      onTokens: (t) => seenA.push(`${t.access}:${t.refresh}`),
    });
    const b = new ChatGPTSession({
      dir,
      client: fake.client({ now: () => now }),
      lock: { pollMs: 5, timeoutMs: 2000 },
      onTokens: (t) => seenB.push(`${t.access}:${t.refresh}`),
    });

    expect(await b.getAccessToken()).toBe("access-0");
    now = NOW + 3_600_000;
    expect(await a.getAccessToken()).toBe("access-1");
    expect(seenA).toEqual(["access-1:refresh-1"]);

    expect(await b.getAccessToken({ force: true })).toBe("access-1");
    expect(seenB).toEqual(["access-0:refresh-0", "access-1:refresh-1"]);
    expect(refreshes()).toHaveLength(1);
  });
});

describe("claimPlanNotice", () => {
  test("returns false when not signed in or the directory does not exist", async () => {
    expect(await claimPlanNotice(tempDir())).toBe(false);
    expect(await claimPlanNotice(path.join(tempDir(), "missing"))).toBe(false);
  });

  test("claims the notice once", async () => {
    const dir = tempDir();
    saveAuth(dir, { ...STATE, noticeShown: false });
    expect(await claimPlanNotice(dir)).toBe(true);
    expect(loadAuth(dir)?.noticeShown).toBe(true);
    expect(await claimPlanNotice(dir)).toBe(false);
  });
});
