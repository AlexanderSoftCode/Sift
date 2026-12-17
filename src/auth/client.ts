import { AuthError } from "./errors";
import type { Tokens } from "./store";

export const AUTH_FETCH_TIMEOUT_MS = 30_000;
export const CLOCK_LEEWAY_S = 60;
export const SCOPES =
  "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const AGENT_NAME = "Sift";

export interface AuthEndpoints {
  readonly issuer: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly resource: string;
}

export const OPENAI_AUTH: AuthEndpoints = {
  issuer: "https://auth.openai.com",
  authorizeUrl: "https://auth.openai.com/api/accounts/authorize",
  tokenUrl: "https://auth.openai.com/api/accounts/oauth/token",
  resource: "https://api.openai.com/v1",
};

export type AuthFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface AuthClientOptions {
  readonly endpoints?: AuthEndpoints;
  readonly fetch?: AuthFetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

export interface Discovery {
  readonly revocationEndpoint: string;
  readonly jwksUri: string;
}

export interface FormReply {
  readonly ok: boolean;
  readonly status: number;
  readonly body?: Record<string, unknown>;
}

export interface IdTokenAccount {
  readonly sub: string;
  readonly email?: string;
}

interface RsaKey {
  readonly n: string;
  readonly e: string;
}

export class AuthClient {
  readonly endpoints: AuthEndpoints;
  readonly now: () => number;
  private readonly fetchFn: AuthFetch;
  private readonly timeoutMs: number;
  private discovery?: Discovery;
  private keys?: readonly Record<string, unknown>[];

  constructor(opts: AuthClientOptions = {}) {
    this.endpoints = opts.endpoints ?? OPENAI_AUTH;
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? AUTH_FETCH_TIMEOUT_MS;
  }

  async discover(signal?: AbortSignal): Promise<Discovery> {
    if (this.discovery) return this.discovery;
    const d = await this.loadDiscovery(signal);
    this.discovery = d;
    return d;
  }

  async request(
    url: string,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly status: number; readonly text: string }> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const res = await this.fetchFn(url, { ...init, signal: requestSignal });
      return { ok: res.ok, status: res.status, text: await res.text() };
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      const reason = timeout.aborted
        ? `no reply within ${this.timeoutMs / 1000} s`
        : err instanceof Error
          ? err.message
          : String(err);
      throw new AuthError(`could not reach ${new URL(url).origin}: ${reason}`, { cause: err });
    }
  }

  async getJson(url: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const origin = new URL(url).origin;
    const res = await this.request(
      url,
      { method: "GET", headers: { accept: "application/json" } },
      signal,
    );
    if (!res.ok) throw new AuthError(`${origin} returned HTTP ${res.status}`);
    let body: unknown;
    try {
      body = JSON.parse(res.text);
    } catch (err) {
      throw new AuthError(`${origin} returned invalid JSON`, { cause: err });
    }
    if (!isRecord(body)) {
      throw new AuthError(`${origin} did not return a JSON object`);
    }

    return body;
  }

  private async loadDiscovery(signal?: AbortSignal): Promise<Discovery> {
    const issuer = this.endpoints.issuer;
    const doc = await this.getJson(`${issuer}/.well-known/openid-configuration`, signal);
    if (doc.issuer !== issuer) {
      throw new AuthError(`the sign-in discovery document names the wrong issuer`);
    }
    return {
      revocationEndpoint: this.endpointUrl(doc, "revocation_endpoint"),
      jwksUri: this.endpointUrl(doc, "jwks_uri"),
    };
  }
  private endpointUrl(doc: Record<string, unknown>, field: string): string {
    const raw = doc[field];
    if (typeof raw !== "string") {
      throw new AuthError(`the sign-in discovery document has no valid ${field}`);
    }
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new AuthError(`the sign-in discovery document has an invalid ${field}`);
    }
    const insecureAllowed = new URL(this.endpoints.issuer).protocol === "http:";
    if (url.protocol !== "https:" && !(insecureAllowed && url.protocol === "http:")) {
      throw new AuthError(`the sign-in discovery document's ${field} is not https`);
    }
    return url.toString();
  }

  async postForm(
    url: string,
    params: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<FormReply> {
    const res = await this.request(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams(params).toString(),
      },
      signal,
    );
    let body: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(res.text);
      if (isRecord(parsed)) body = parsed;
    } catch {
      // Non-JSON responses still carry a useful HTTP status.
    }

    return { ok: res.ok, status: res.status, body };
  }

  async verifyIdToken(
    token: string,
    expected: { readonly clientId: string; readonly nonce: string },
    signal?: AbortSignal,
  ): Promise<IdTokenAccount> {
    const parts = token.split(".");
    if (parts.length !== 3) throw invalidIdToken("it is not a JWT");
    const [h = "", p = "", s = ""] = parts;
    const header = decodeJson(h);
    const claims = decodeJson(p);
    if (header === undefined || claims === undefined) throw invalidIdToken("it is not valid JSON");
    if (header.alg !== "RS256") throw invalidIdToken(`unexpected algorithm ${String(header.alg)}`);
    if (typeof header.kid !== "string" || header.kid === "")
      throw invalidIdToken("it has no key id");

    const jwk = await this.key(header.kid, signal);
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      Buffer.from(s, "base64url"),
      new TextEncoder().encode(`${h}.${p}`),
    );
    if (!valid) throw invalidIdToken("the signature does not match");

    const now = Math.floor(this.now() / 1000);
    if (claims.iss !== this.endpoints.issuer) throw invalidIdToken("wrong issuer");
    const aud = claims.aud;
    const audOk = Array.isArray(aud) ? aud.includes(expected.clientId) : aud === expected.clientId;
    const azpRequired = Array.isArray(aud) && aud.length > 1;
    const azpOk = claims.azp === undefined ? !azpRequired : claims.azp === expected.clientId;
    if (!audOk || !azpOk) throw invalidIdToken("wrong audience");
    if (typeof claims.exp !== "number" || claims.exp + CLOCK_LEEWAY_S < now) {
      throw invalidIdToken("it has expired");
    }
    if (typeof claims.nbf === "number" && claims.nbf - CLOCK_LEEWAY_S > now) {
      throw invalidIdToken("it is not valid yet");
    }
    if (claims.nonce !== expected.nonce) throw invalidIdToken("wrong nonce");
    if (typeof claims.sub !== "string" || claims.sub === "")
      throw invalidIdToken("it has no subject");
    return {
      sub: claims.sub,
      ...(typeof claims.email === "string" ? { email: claims.email } : {}),
    };
  }
  private async key(kid: string, signal?: AbortSignal): Promise<RsaKey> {
    for (const refetch of [false, true]) {
      if (refetch || this.keys === undefined) this.keys = await this.loadKeys(signal);
      const jwk = this.keys.find(
        (k) =>
          k.kid === kid &&
          k.kty === "RSA" &&
          (k.use === undefined || k.use === "sig") &&
          (k.alg === undefined || k.alg === "RS256"),
      );
      if (typeof jwk?.n === "string" && jwk.n !== "" && typeof jwk.e === "string" && jwk.e !== "") {
        return { n: jwk.n, e: jwk.e };
      }
    }
    throw invalidIdToken(`unknown signing key ${kid}`);
  }

  private async loadKeys(signal?: AbortSignal): Promise<readonly Record<string, unknown>[]> {
    const { jwksUri } = await this.discover(signal);
    const doc = await this.getJson(jwksUri, signal);
    if (!Array.isArray(doc.keys)) throw new AuthError("the sign-in key set has no keys list");
    return doc.keys.filter(isRecord);
  }
}

function invalidIdToken(why: string): AuthError {
  return new AuthError(`the sign-in returned an invalid ID token: ${why}`);
}

function decodeJson(part: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function tokensFrom(
  body: Record<string, unknown> | undefined,
  now: number,
  prev?: Tokens,
): Tokens | undefined {
  const access = body?.access_token;
  const refresh = body?.refresh_token ?? prev?.refresh;
  const expiresIn = body?.expires_in;
  if (typeof access !== "string" || access === "") return undefined;
  if (typeof refresh !== "string" || refresh === "") return undefined;
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    return undefined;
  }
  const scope = typeof body?.scope === "string" ? body.scope : (prev?.scope ?? SCOPES);
  return { access, refresh, expiresAt: now + expiresIn * 1000, scope };
}

export function hasPlanScope(scope: string): boolean {
  return scope.split(" ").includes(PLAN_SCOPE);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
