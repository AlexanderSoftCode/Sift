import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  AUTH_FETCH_TIMEOUT_MS,
  AuthClient,
  CLOCK_LEEWAY_S,
  hasPlanScope,
  OPENAI_AUTH,
  PLAN_SCOPE,
  SCOPES,
} from "./client";
import { type FakeAuth, fakeAuth, ISSUED_ID, NOW, signingKey, signJwt } from "./fake_auth";

let fake: FakeAuth;
beforeEach(async () => {
  fake = await fakeAuth();
});
afterEach(() => fake.stop());

const EXPECT = { clientId: ISSUED_ID, nonce: "n-1" };

describe("constants", () => {
  test("official endpoints, scopes and limits", () => {
    expect(OPENAI_AUTH).toEqual({
      issuer: "https://auth.openai.com",
      authorizeUrl: "https://auth.openai.com/api/accounts/authorize",
      tokenUrl: "https://auth.openai.com/api/accounts/oauth/token",
      resource: "https://api.openai.com/v1",
    });
    expect(SCOPES).toBe(
      "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
    );
    expect(PLAN_SCOPE).toBe("chatgpt.tokens.use.direct");
    expect([AUTH_FETCH_TIMEOUT_MS, CLOCK_LEEWAY_S]).toEqual([30_000, 60]);
  });

  test("hasPlanScope matches whole scope names only", () => {
    expect(hasPlanScope(SCOPES)).toBe(true);
    expect(hasPlanScope("openid chatgpt.tokens.use.direct.extra")).toBe(false);
    expect(hasPlanScope("")).toBe(false);
  });
});

describe("discovery", () => {
  test("reads the revocation endpoint and JWKS URI once", async () => {
    const client = fake.client();
    const first = await client.discover();
    await client.discover();
    expect(first).toEqual({
      revocationEndpoint: `${fake.issuer}/revoke`,
      jwksUri: `${fake.issuer}/jwks`,
    });
    expect(fake.requests.filter((r) => r.path.includes("openid-configuration"))).toHaveLength(1);
  });

  test("a wrong issuer is refused", async () => {
    fake.discovery = { ...fake.discovery, issuer: "https://evil.example" };
    await expect(fake.client().discover()).rejects.toThrow(
      "the sign-in discovery document names the wrong issuer",
    );
  });

  test("a failed discovery is not cached", async () => {
    const client = fake.client();
    fake.discovery = { ...fake.discovery, issuer: "https://evil.example" };
    await expect(client.discover()).rejects.toThrow();
    fake.discovery = { ...fake.discovery, issuer: fake.issuer };
    await expect(client.discover()).resolves.toEqual({
      revocationEndpoint: `${fake.issuer}/revoke`,
      jwksUri: `${fake.issuer}/jwks`,
    });
  });

  test("an https issuer refuses plain-http endpoints", async () => {
    const client = new AuthClient({
      endpoints: { ...OPENAI_AUTH, issuer: "https://auth.test" },
      fetch: async () =>
        Response.json({
          issuer: "https://auth.test",
          jwks_uri: "https://auth.test/jwks",
          revocation_endpoint: "http://auth.test/revoke",
        }),
    });
    await expect(client.discover()).rejects.toThrow(
      "the sign-in discovery document's revocation_endpoint is not https",
    );
  });

  test("a missing endpoint is refused", async () => {
    fake.discovery = { issuer: fake.issuer, revocation_endpoint: `${fake.issuer}/revoke` };
    await expect(fake.client().discover()).rejects.toThrow(
      "the sign-in discovery document has no valid jwks_uri",
    );
  });

  test("an unreachable server names the origin; a slow one times out", async () => {
    const down = new AuthClient({
      endpoints: { ...OPENAI_AUTH, issuer: "https://auth.test" },
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    await expect(down.discover()).rejects.toThrow(
      "could not reach https://auth.test: fetch failed",
    );
    const slow = new AuthClient({
      endpoints: { ...OPENAI_AUTH, issuer: "https://auth.test" },
      timeoutMs: 50,
      fetch: (_url, init) =>
        new Promise((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    });
    await expect(slow.discover()).rejects.toThrow(
      "could not reach https://auth.test: no reply within 0.05 s",
    );
  });

  test("a body that stalls after the headers times out", async () => {
    const stall = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("{")) }),
          {
            headers: { "content-type": "application/json" },
          },
        ),
    });
    try {
      const issuer = `http://127.0.0.1:${stall.port}`;
      const client = new AuthClient({ endpoints: { ...OPENAI_AUTH, issuer }, timeoutMs: 100 });
      await expect(client.discover()).rejects.toThrow(
        `could not reach ${issuer}: no reply within 0.1 s`,
      );
    } finally {
      void stall.stop(true);
    }
  });

  test("an HTTP error names the status", async () => {
    fake.discovery = {};
    const client = new AuthClient({
      endpoints: fake.endpoints,
      fetch: async () => new Response("", { status: 503 }),
    });
    await expect(client.discover()).rejects.toThrow(`${fake.issuer} returned HTTP 503`);
  });

  test("one caller aborting does not fail a concurrent discovery", async () => {
    const client = new AuthClient({
      endpoints: fake.endpoints,
      fetch: async (_url, init) => {
        await Bun.sleep(40);
        if (init.signal?.aborted) throw init.signal.reason;
        return Response.json(fake.discovery);
      },
    });
    const ctrl = new AbortController();
    const reason = new Error("caller-a");
    const first = client.discover(ctrl.signal);
    const second = client.discover();
    setTimeout(() => ctrl.abort(reason), 10);
    await expect(first).rejects.toBe(reason);
    expect(await second).toEqual({
      revocationEndpoint: `${fake.issuer}/revoke`,
      jwksUri: `${fake.issuer}/jwks`,
    });
  });
});

describe("ID token", () => {
  test("a valid token returns the subject and email", async () => {
    const token = await fake.idToken({ nonce: "n-1" });
    expect(await fake.client().verifyIdToken(token, EXPECT)).toEqual({
      sub: "user-1",
      email: "dev@example.com",
    });
  });

  test("email is optional", async () => {
    const token = await fake.idToken({ nonce: "n-1", email: undefined });
    expect(await fake.client().verifyIdToken(token, EXPECT)).toEqual({ sub: "user-1" });
  });

  test("a rotated key is fetched once more", async () => {
    const client = fake.client();
    await client.verifyIdToken(await fake.idToken({ nonce: "n-1" }), EXPECT);
    const next = await signingKey("k2");
    fake.keys = [next.jwk];
    const token = await signJwt(next, {
      iss: fake.issuer,
      aud: ISSUED_ID,
      sub: "user-1",
      exp: NOW / 1000 + 60,
      nonce: "n-1",
    });
    expect((await client.verifyIdToken(token, EXPECT)).sub).toBe("user-1");
    expect(fake.requests.filter((r) => r.path === "/jwks")).toHaveLength(2);
  });

  test("an unknown key after a refetch is refused", async () => {
    const other = await signingKey("k9");
    const token = await signJwt(other, {
      iss: fake.issuer,
      aud: ISSUED_ID,
      sub: "u",
      nonce: "n-1",
    });
    await expect(fake.client().verifyIdToken(token, EXPECT)).rejects.toThrow(
      "the sign-in returned an invalid ID token: unknown signing key k9",
    );
    expect(fake.requests.filter((r) => r.path === "/jwks")).toHaveLength(2);
  });

  test("a JWKS key marked for encryption or another algorithm is ignored", async () => {
    const token = await fake.idToken({ nonce: "n-1" });
    for (const extra of [{ use: "enc" }, { alg: "RS384" }]) {
      fake.keys = [{ ...fake.key.jwk, ...extra }];
      await expect(fake.client().verifyIdToken(token, EXPECT)).rejects.toThrow(
        "the sign-in returned an invalid ID token: unknown signing key k1",
      );
    }
  });

  test("a token signed by another key with the same kid fails the signature", async () => {
    const forged = await signingKey("k1");
    const token = await signJwt(forged, {
      iss: fake.issuer,
      aud: ISSUED_ID,
      sub: "u",
      exp: NOW / 1000 + 60,
      nonce: "n-1",
    });
    await expect(fake.client().verifyIdToken(token, EXPECT)).rejects.toThrow(
      "the sign-in returned an invalid ID token: the signature does not match",
    );
  });

  test.each([
    ["none", { alg: "none", kid: "k1" }, "unexpected algorithm none"],
    ["HS256", { alg: "HS256", kid: "k1" }, "unexpected algorithm HS256"],
    ["no kid", { alg: "RS256" }, "it has no key id"],
  ])("header %s is refused", async (_, header, why) => {
    const token = await signJwt(fake.key, { iss: fake.issuer, aud: ISSUED_ID, sub: "u" }, header);
    await expect(fake.client().verifyIdToken(token, EXPECT)).rejects.toThrow(
      `the sign-in returned an invalid ID token: ${why}`,
    );
  });

  test("malformed tokens are refused", async () => {
    const client = fake.client();
    await expect(client.verifyIdToken("a.b", EXPECT)).rejects.toThrow("it is not a JWT");
    await expect(client.verifyIdToken("x.y.z", EXPECT)).rejects.toThrow("it is not valid JSON");
  });

  test.each([
    ["wrong issuer", { iss: "https://evil.example" }, "wrong issuer"],
    ["wrong audience", { aud: "oaiapp_other" }, "wrong audience"],
    ["string audience with another azp", { aud: ISSUED_ID, azp: "oaiapp_other" }, "wrong audience"],
    [
      "single-element audience list with another azp",
      { aud: [ISSUED_ID], azp: "oaiapp_other" },
      "wrong audience",
    ],
    ["audience list without azp", { aud: [ISSUED_ID, "x"] }, "wrong audience"],
    ["audience list with another azp", { aud: [ISSUED_ID, "x"], azp: "x" }, "wrong audience"],
    ["expired past the leeway", { exp: NOW / 1000 - 61 }, "it has expired"],
    ["no expiry", { exp: undefined }, "it has expired"],
    ["not yet valid past the leeway", { nbf: NOW / 1000 + 61 }, "it is not valid yet"],
    ["wrong nonce", { nonce: "n-2" }, "wrong nonce"],
    ["no subject", { sub: "" }, "it has no subject"],
  ])("%s is refused", async (_, claims, why) => {
    const token = await fake.idToken({ nonce: "n-1", ...claims });
    await expect(fake.client().verifyIdToken(token, EXPECT)).rejects.toThrow(
      `the sign-in returned an invalid ID token: ${why}`,
    );
  });

  test.each([
    ["a single-element audience list without azp", { aud: [ISSUED_ID] }],
    ["a string audience with matching azp", { aud: ISSUED_ID, azp: ISSUED_ID }],
    ["an audience list with azp", { aud: [ISSUED_ID, "x"], azp: ISSUED_ID }],
    ["expiry within the leeway", { exp: NOW / 1000 - 59 }],
    ["not-before within the leeway", { nbf: NOW / 1000 + 59 }],
  ])("%s is accepted", async (_, claims) => {
    const token = await fake.idToken({ nonce: "n-1", ...claims });
    expect((await fake.client().verifyIdToken(token, EXPECT)).sub).toBe("user-1");
  });
});
