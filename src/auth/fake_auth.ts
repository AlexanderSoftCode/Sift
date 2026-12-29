import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuthClient, type AuthEndpoints, SCOPES } from "./client";

export interface PublicJwk {
  readonly kty: string;
  readonly kid: string;
  readonly n?: string;
  readonly e?: string;
}

export const ISSUED_ID = "oaiapp_test123";

export interface SigningKey {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly jwk: PublicJwk;
}

export async function signingKey(kid: string): Promise<SigningKey> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk: { kty: "RSA", kid, n: pub.n, e: pub.e } };
}

export async function signJwt(
  key: SigningKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "RS256", kid: key.kid, typ: "JWT" },
): Promise<string> {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const input = `${enc(header)}.${enc(claims)}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key.privateKey,
    new TextEncoder().encode(input),
  );
  return `${input}.${Buffer.from(sig).toString("base64url")}`;
}

export type Route = (req: Request, form: URLSearchParams) => Response | Promise<Response>;

export interface FakeAuth {
  readonly issuer: string;
  readonly endpoints: AuthEndpoints;
  readonly key: SigningKey;
  readonly requests: { path: string; form: URLSearchParams }[];
  keys: PublicJwk[];
  discovery: Record<string, unknown>;
  token: Route;
  revoke: Route;
  client(opts?: { now?: () => number; timeoutMs?: number }): AuthClient;
  idToken(claims?: Record<string, unknown>): Promise<string>;
  stop(): void;
}

export const NOW = Date.parse("2026-12-08T12:00:00Z");

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// Generating an RSA key takes about 50 ms, so every fakeAuth() in a file shares one.
let sharedKey: Promise<SigningKey> | undefined;

export async function fakeAuth(): Promise<FakeAuth> {
  sharedKey ??= signingKey("k1");
  const key = await sharedKey;
  const requests: FakeAuth["requests"] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const form = new URLSearchParams(req.method === "POST" ? await req.text() : "");
      requests.push({ path: url.pathname, form });
      switch (url.pathname) {
        case "/.well-known/openid-configuration":
          return json(fake.discovery);
        case "/jwks":
          return json({ keys: fake.keys });
        case "/token":
          return fake.token(req, form);
        case "/revoke":
          return fake.revoke(req, form);
        default:
          return new Response("not found", { status: 404 });
      }
    },
  });
  const issuer = `http://127.0.0.1:${server.port}`;
  const endpoints: AuthEndpoints = {
    issuer,
    authorizeUrl: `${issuer}/authorize`,
    tokenUrl: `${issuer}/token`,
    resource: "https://api.openai.com/v1",
  };
  const fake: FakeAuth = {
    issuer,
    endpoints,
    key,
    requests,
    keys: [key.jwk],
    discovery: { issuer, jwks_uri: `${issuer}/jwks`, revocation_endpoint: `${issuer}/revoke` },
    token: () => json({ error: "unconfigured" }, 500),
    revoke: () => new Response("", { status: 200 }),
    client: (opts = {}) =>
      new AuthClient({ endpoints, now: opts.now ?? (() => NOW), timeoutMs: opts.timeoutMs }),
    idToken: (claims = {}) =>
      signJwt(key, {
        iss: issuer,
        aud: ISSUED_ID,
        sub: "user-1",
        email: "dev@example.com",
        exp: NOW / 1000 + 3600,
        iat: NOW / 1000,
        ...claims,
      }),
    stop: () => {
      void server.stop(true);
    },
  };
  return fake;
}

export function tokenReply(n: number, extra: Record<string, unknown> = {}): Response {
  return json({
    access_token: `access-${n}`,
    refresh_token: `refresh-${n}`,
    token_type: "Bearer",
    expires_in: 3600,
    scope: SCOPES,
    ...extra,
  });
}

export function tempDir(): string {
  return path.join(mkdtempSync(path.join(os.tmpdir(), "sift-auth-")), "sift");
}
