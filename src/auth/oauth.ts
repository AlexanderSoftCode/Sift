import path from "node:path";
import {
  AGENT_NAME,
  type AuthClient,
  DYNAMIC_CLIENT_ID,
  hasPlanScope,
  SCOPES,
  tokensFrom,
} from "./client";
import { AuthError } from "./errors";
import { withFileLock } from "./lock";
import { pkceChallenge, randomToken } from "./pkce";
import { isSignedIn } from "./session";
import { LOCK_FILE, loadAuth, newAuthState, saveAuth } from "./store";
import { timingSafeEqual } from "node:crypto";

export const CALLBACK_PATH = "/auth/callback";
export const DEFAULT_CALLBACK_PORT = 1455;
export const LOGIN_TIMEOUT_MS = 300_000;
export const REVOKE_ATTEMPTS = 3;

export interface LoginOptions {
  readonly dir: string;
  readonly client: AuthClient;
  readonly print: (line: string) => void;
  readonly openBrowser?: (url: string) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly port?: number;
  readonly timeoutMs?: number;
  readonly uid?: number;
}

export interface LoginResult {
  readonly email?: string;
  readonly planUsage: boolean;
}

export interface LogoutOptions {
  readonly dir: string;
  readonly client: AuthClient;
  readonly signal?: AbortSignal;
  readonly uid?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface LogoutResult {
  readonly wasSignedIn: boolean;
  readonly revoked: boolean;
}

interface Callback {
  readonly code: string;
  readonly clientId?: string;
}

export async function login(opts: LoginOptions): Promise<LoginResult> {
  opts.signal?.throwIfAborted();
  const { dir, client } = opts;
  const store = { uid: opts.uid };
  const lockPath = path.join(dir, LOCK_FILE);
  let initial = loadAuth(opts.dir, { uid: opts.uid });

  if (initial === undefined) {
    initial = newAuthState();
    saveAuth(dir, initial, store);
  }
  const issuedId = initial.clientId;
  const state = randomToken(32);
  const nonce = randomToken(32);
  const verifier = randomToken(32);

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(opts.signal?.reason);
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => ctrl.abort(new AuthError("timed out waiting for the browser sign-in")),
    opts.timeoutMs ?? LOGIN_TIMEOUT_MS,
  );

  const { promise: callback, resolve, reject } = Promise.withResolvers<Callback>();
  // Abort can reject the callback before the browser launch finishes.
  callback.catch(() => undefined);
  ctrl.signal.addEventListener("abort", () => reject(ctrl.signal.reason), { once: true });
  let settled = false;
  const handle = (req: Request): Response => {
    const url = new URL(req.url);
    if (req.method !== "GET" || url.pathname !== CALLBACK_PATH) {
      return page("not found", 404);
    }
    if (settled || !sameSecret(url.searchParams.get("state") ?? "", state)) {
      return page("Sign-in failed. Check your terminal.", 400);
    }
    settled = true;
    const error = url.searchParams.get("error");
    if (error !== null) {
      reject(
        new AuthError(
          error === "access_denied"
            ? "sign-in was cancelled in the browser"
            : `sign-in failed: ${error}`,
        ),
      );
      return page("Sign-in failed. Check your terminal.", 400);
    }
    const code = url.searchParams.get("code");
    if (!code) {
      reject(new AuthError("the sign-in callback had no code"));
      return page("Sign-in failed. Check your terminal.", 400);
    }
    const clientId = url.searchParams.get("client_id");
    resolve({
      code,
      ...(clientId ? { clientId } : {}),
    });
    return page("Signed in. You can close this tab.", 200);
  };
  const server = serve(opts.port ?? DEFAULT_CALLBACK_PORT, handle);
  try {
    const redirectUri = `http://127.0.0.1:${server.port}${CALLBACK_PATH}`;
    const params = new URLSearchParams({
      client_id: issuedId ?? DYNAMIC_CLIENT_ID,
      ...(issuedId === undefined ? { agent_name_hint: AGENT_NAME } : {}),
      ext_agent_host_id: initial.hostId,
      ...(initial.account?.email !== undefined ? { login_hint: initial.account.email } : {}),
      response_type: "code",
      redirect_uri: redirectUri,
      scope: SCOPES,
      resource: client.endpoints.resource,
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: await pkceChallenge(verifier),
    });
    const authorizeUrl = `${client.endpoints.authorizeUrl}?${params}`;
    opts.print("Opening your browser to sign in with ChatGPT. If it does not open, visit:");
    opts.print(authorizeUrl);
    try {
      await (opts.openBrowser ?? openInBrowser)(authorizeUrl);
    } catch {
      // The printed URL still works on systems without a browser launcher.
    }

    const cb = await callback;

    if (issuedId === undefined) {
      if (cb.clientId === undefined || cb.clientId === "" || cb.clientId === DYNAMIC_CLIENT_ID) {
        throw new AuthError(
          "the sign-in did not register Sift (no client id was issued); run `sift login` again",
        );
      }
    } else if (cb.clientId !== undefined && cb.clientId !== issuedId) {
      throw new AuthError("the sign-in callback named a different client id");
    }

    const clientId = issuedId ?? cb.clientId ?? "";
    if (issuedId === undefined) {
      await withFileLock(
        lockPath,
        async () => {
          const current = loadAuth(dir, store) ?? initial;
          saveAuth(dir, { ...current, clientId }, store);
        },
        { signal: ctrl.signal },
      );
    }
    const reply = await client.postForm(
      client.endpoints.tokenUrl,
      {
        grant_type: "authorization_code",
        client_id: clientId,
        code: cb.code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        resource: client.endpoints.resource,
      },
      ctrl.signal,
    );
    const tokens = tokensFrom(reply.body, client.now(), undefined);
    if (reply.status !== 200 || tokens === undefined || typeof reply.body?.id_token !== "string") {
      const code =
        typeof reply.body?.error === "string" ? reply.body.error : `HTTP ${reply.status}`;
      throw new AuthError(
        code === "invalid_grant"
          ? "the sign-in code was rejected; run `sift login` again"
          : `the sign-in token exchange failed: ${code}`,
      );
    }
    const account = await client.verifyIdToken(
      reply.body.id_token,
      { clientId, nonce },
      ctrl.signal,
    );

    await withFileLock(
      lockPath,
      async () => {
        const current = loadAuth(dir, store) ?? initial;
        saveAuth(dir, { ...current, clientId, account, tokens }, store);
      },
      { signal: ctrl.signal },
    );
    return {
      ...(account.email !== undefined ? { email: account.email } : {}),
      planUsage: hasPlanScope(tokens.scope),
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    void server.stop(true);
  }
}

export async function logout(opts: LogoutOptions): Promise<LogoutResult> {
  const store = { uid: opts.uid };
  if (loadAuth(opts.dir, store) === undefined) return { wasSignedIn: false, revoked: false };
  const captured = await withFileLock(
    path.join(opts.dir, LOCK_FILE),
    async () => {
      const current = loadAuth(opts.dir, store);
      if (!isSignedIn(current)) return undefined;
      const { tokens, ...rest } = current;
      saveAuth(opts.dir, rest, store);
      return { refresh: tokens.refresh, clientId: current.clientId };
    },
    { signal: opts.signal },
  );
  if (captured === undefined) return { wasSignedIn: false, revoked: false };
  const revoked = await revoke(opts, captured.refresh, captured.clientId);
  return { wasSignedIn: true, revoked };
}

async function revoke(opts: LogoutOptions, token: string, clientId: string): Promise<boolean> {
  const sleep = opts.sleep ?? Bun.sleep;
  let endpoint: string;
  try {
    endpoint = (await opts.client.discover(opts.signal)).revocationEndpoint;
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    return false;
  }
  for (let attempt = 1; attempt <= REVOKE_ATTEMPTS; attempt++) {
    try {
      const reply = await opts.client.postForm(
        endpoint,
        { token, token_type_hint: "refresh_token", client_id: clientId },
        opts.signal,
      );
      if (reply.status === 200) return true;
      if (reply.status < 500) return false;
    } catch (err) {
      if (opts.signal?.aborted) throw err;
    }
    if (attempt < REVOKE_ATTEMPTS) await sleep(500 * 2 ** (attempt - 1));
  }
  return false;
}

function page(message: string, status: number): Response {
  return new Response(`<!doctype html><title>Sift</title><p>${message}</p>`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function serve(port: number, fetch: (req: Request) => Response): ReturnType<typeof Bun.serve> {
  try {
    return Bun.serve({ hostname: "127.0.0.1", port, fetch });
  } catch (err) {
    if (port === 0 || (err as NodeJS.ErrnoException)?.code !== "EADDRINUSE") throw err;
    return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  }
}

function openInBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  Bun.spawn([cmd, url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
}
