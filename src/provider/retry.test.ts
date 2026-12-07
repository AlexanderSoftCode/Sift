import { describe, expect, test } from "bun:test";
import { APIError } from "./errors";
import {
  BASE_DELAY_MS,
  backoffDelay,
  errorFromResponse,
  errorFromStreamEvent,
  JITTER,
  MAX_BACKOFF_MS,
  MAX_RETRIES,
  MAX_SERVER_DELAY_MS,
  retryDelayFromHeaders,
} from "./retry";

const NOW = Date.parse("2026-12-02T12:00:00Z");

function h(init: Record<string, string>): Headers {
  return new Headers(init);
}

describe("constants", () => {
  test("match the decided policy", () => {
    expect([MAX_RETRIES, BASE_DELAY_MS, MAX_BACKOFF_MS, JITTER, MAX_SERVER_DELAY_MS]).toEqual([
      3, 500, 10_000, 0.15, 60_000,
    ]);
  });
});

describe("backoffDelay", () => {
  test("doubles from 500 ms with no jitter at random 0.5", () => {
    expect([1, 2, 3, 4].map((r) => backoffDelay(r, () => 0.5))).toEqual([500, 1000, 2000, 4000]);
  });

  test("jitter spans -15% to +15%", () => {
    expect(backoffDelay(1, () => 0)).toBeCloseTo(425);
    expect(backoffDelay(1, () => 1)).toBeCloseTo(575);
    expect(backoffDelay(3, () => 0)).toBeCloseTo(1700);
  });

  test("caps at 10 s before jitter", () => {
    expect(backoffDelay(6, () => 0.5)).toBe(10_000);
    expect(backoffDelay(20, () => 1)).toBeCloseTo(11_500);
  });
});

describe("retryDelayFromHeaders", () => {
  test("fractional Retry-After seconds do not overshoot by 1 ms from float error", () => {
    expect(retryDelayFromHeaders(h({ "retry-after": "2.007" }), NOW)).toBe(2007);
  });

  test("no headers", () => {
    expect(retryDelayFromHeaders(h({}), NOW)).toBeUndefined();
  });

  test("retry-after-ms wins over Retry-After", () => {
    expect(retryDelayFromHeaders(h({ "retry-after-ms": "250", "retry-after": "60" }), NOW)).toBe(
      250,
    );
  });

  test("an empty retry-after-ms does not override Retry-After (opencode #63174)", () => {
    expect(retryDelayFromHeaders(h({ "retry-after-ms": "", "retry-after": "60" }), NOW)).toBe(
      60_000,
    );
  });

  test("zero, negative or garbage retry-after-ms falls back to Retry-After", () => {
    for (const ms of ["0", "-5", "abc", "  "]) {
      expect(retryDelayFromHeaders(h({ "retry-after-ms": ms, "retry-after": "2" }), NOW)).toBe(
        2000,
      );
    }
  });

  test("Retry-After in seconds, including fractional seconds", () => {
    expect(retryDelayFromHeaders(h({ "retry-after": "3" }), NOW)).toBe(3000);
    expect(retryDelayFromHeaders(h({ "retry-after": "1.5" }), NOW)).toBe(1500);
    expect(retryDelayFromHeaders(h({ "retry-after": " 7 " }), NOW)).toBe(7000);
  });

  test("Retry-After: 0 means retry now", () => {
    expect(retryDelayFromHeaders(h({ "retry-after": "0" }), NOW)).toBe(0);
  });

  test("an empty Retry-After is ignored, not 0", () => {
    expect(retryDelayFromHeaders(h({ "retry-after": "" }), NOW)).toBeUndefined();
    expect(retryDelayFromHeaders(h({ "retry-after": "   " }), NOW)).toBeUndefined();
  });

  test("a negative Retry-After is ignored, not parsed as a date", () => {
    expect(retryDelayFromHeaders(h({ "retry-after": "-5" }), NOW)).toBeUndefined();
  });

  test("Retry-After as an HTTP-date", () => {
    expect(retryDelayFromHeaders(h({ "retry-after": "Wed, 02 Dec 2026 12:00:30 GMT" }), NOW)).toBe(
      30_000,
    );
  });

  test("a past HTTP-date clamps to 0", () => {
    expect(retryDelayFromHeaders(h({ "retry-after": "Wed, 02 Dec 2026 11:00:00 GMT" }), NOW)).toBe(
      0,
    );
  });

  test("an unparsable Retry-After is ignored", () => {
    expect(retryDelayFromHeaders(h({ "retry-after": "soon" }), NOW)).toBeUndefined();
  });

  test("numbers that Date.parse would read as a date are seconds", () => {
    expect(retryDelayFromHeaders(h({ "retry-after": "+5" }), NOW)).toBe(5000);
    expect(retryDelayFromHeaders(h({ "retry-after": ".5" }), NOW)).toBe(500);
  });
});

function resp(status: number, body = "", headers: Record<string, string> = {}, statusText = "") {
  return errorFromResponse(status, statusText, h(headers), body, NOW);
}

describe("errorFromResponse", () => {
  test("x-should-retry is ignored on status below 400", () => {
    expect(resp(200, "", { "x-should-retry": "true" }).retryable).toBe(false);
    expect(resp(302, "", { "x-should-retry": "true" }).retryable).toBe(false);
  });

  test("uses a string error field as the message", () => {
    const err = resp(429, JSON.stringify({ error: "rate limit exceeded" }));
    expect(err.message).toBe("rate limit exceeded");
  });

  test.each([
    [400, "bad_request", false],
    [401, "auth", false],
    [403, "auth", false],
    [404, "not_found", false],
    [408, "timeout", true],
    [409, "server", true],
    [422, "bad_request", false],
    [429, "rate_limit", true],
    [418, "bad_request", false],
    [500, "server", true],
    [502, "server", true],
    [503, "server", true],
    [529, "server", true],
  ] as const)("status %d is %s (retryable %p)", (status, kind, retryable) => {
    const err = resp(status);
    expect(err).toBeInstanceOf(APIError);
    expect(err.kind).toBe(kind);
    expect(err.status).toBe(status);
    expect(err.retryable).toBe(retryable);
  });

  test("uses the provider's error message", () => {
    const err = resp(
      400,
      JSON.stringify({ error: { message: "Invalid model", code: "bad_model" } }),
    );
    expect(err.message).toBe("Invalid model");
    expect(err.code).toBe("bad_model");
  });

  test("an HTTP/2 non-JSON error still has a message", () => {
    expect(resp(502, "<html>Bad Gateway</html>").message).toBe("HTTP 502");
    expect(resp(503, "").message).toBe("HTTP 503");
  });

  test("falls back to the status text when there is one", () => {
    expect(resp(502, "", {}, "Bad Gateway").message).toBe("Bad Gateway");
  });

  test("context_length_exceeded becomes code context_length", () => {
    const body = JSON.stringify({
      error: {
        message: "This model's maximum context length is 128000 tokens.",
        code: "context_length_exceeded",
      },
    });
    const err = resp(400, body);
    expect(err.kind).toBe("bad_request");
    expect(err.code).toBe("context_length");
  });

  test("a context-length message without the code also becomes context_length", () => {
    const body = JSON.stringify({ error: { message: "Request exceeds the context window" } });
    expect(resp(400, body).code).toBe("context_length");
  });

  test("a rate limit mentioning tokens is not context_length", () => {
    const body = JSON.stringify({
      error: {
        message: "Rate limit reached: context length tokens per min",
        code: "rate_limit_exceeded",
      },
    });
    const err = resp(429, body);
    expect(err.kind).toBe("rate_limit");
    expect(err.code).toBe("rate_limit_exceeded");
  });

  test("carries the Retry-After delay", () => {
    expect(resp(429, "", { "retry-after": "5" }).retryAfterMs).toBe(5000);
    expect(resp(429).retryAfterMs).toBeUndefined();
  });

  test("x-should-retry overrides the status rule both ways", () => {
    expect(resp(429, "", { "x-should-retry": "false" }).retryable).toBe(false);
    expect(resp(500, "", { "x-should-retry": "false" }).retryable).toBe(false);
    expect(resp(400, "", { "x-should-retry": "true" }).retryable).toBe(true);
    expect(resp(400, "", { "x-should-retry": "maybe" }).retryable).toBe(false);
  });

  test("never includes the request's credentials", () => {
    const err = resp(401, JSON.stringify({ error: { message: "Incorrect API key provided" } }));
    expect(err.message).toBe("Incorrect API key provided");
  });

  test("a status below 400 is a server error", () => {
    expect(resp(200).kind).toBe("server");
  });

  test("x-should-retry is case-insensitive", () => {
    expect(resp(400, "", { "x-should-retry": "True" }).retryable).toBe(true);
    expect(resp(503, "", { "x-should-retry": "FALSE" }).retryable).toBe(false);
  });
});

describe("errorFromStreamEvent", () => {
  test("a non-HTTP numeric status does not mask a valid HTTP numeric code", () => {
    const err = errorFromStreamEvent({ status: 0, code: 429, message: "slow down" });
    expect([err.kind, err.status]).toEqual(["rate_limit", 429]);
  });

  test("timeout type or code maps to timeout", () => {
    expect(errorFromStreamEvent({ type: "timeout_error" }).kind).toBe("timeout");
    expect(errorFromStreamEvent({ code: "request_timeout" }).kind).toBe("timeout");
  });

  test("a numeric status uses the status table", () => {
    const err = errorFromStreamEvent({ message: "overloaded", status: 529 });
    expect([err.kind, err.status, err.message]).toEqual(["server", 529, "overloaded"]);
  });

  test("a numeric code uses the status table (OpenRouter)", () => {
    expect(errorFromStreamEvent({ code: 429, message: "slow down" }).kind).toBe("rate_limit");
    expect(errorFromStreamEvent({ code: 502, message: "upstream" }).kind).toBe("server");
  });

  test.each([
    [{ type: "rate_limit_error" }, "rate_limit"],
    [{ code: "rate_limit_exceeded" }, "rate_limit"],
    [{ type: "authentication_error" }, "auth"],
    [{ code: "invalid_api_key" }, "auth"],
    [{ type: "permission_error" }, "auth"],
    [{ type: "invalid_request_error" }, "bad_request"],
    [{ type: "not_found_error" }, "not_found"],
    [{ type: "server_error" }, "server"],
    [{}, "server"],
  ] as const)("%p is %s", (error, kind) => {
    expect(errorFromStreamEvent(error).kind).toBe(kind);
  });

  test("an invalid request about context length gets code context_length", () => {
    const err = errorFromStreamEvent({
      type: "invalid_request_error",
      code: "context_length_exceeded",
      message: "too long",
    });
    expect([err.kind, err.code]).toEqual(["bad_request", "context_length"]);
  });

  test("a string error is a server error with that message", () => {
    const err = errorFromStreamEvent("boom");
    expect([err.kind, err.message]).toEqual(["server", "boom"]);
  });

  test("a non-object, non-string error still becomes a server error", () => {
    for (const error of ["", 42, null]) {
      const err = errorFromStreamEvent(error);
      expect(err.kind).toBe("server");
      expect(err.message).toBe("the model stream reported an error");
    }
  });

  test("context_length_exceeded without a type is a bad request with code context_length", () => {
    const err = errorFromStreamEvent({ code: "context_length_exceeded", message: "too long" });
    expect([err.kind, err.code]).toEqual(["bad_request", "context_length"]);
  });
});

describe("APIError", () => {
  test("an explicit retryable flag overrides the kind", () => {
    expect(new APIError("rate_limit", "x", { retryable: false }).retryable).toBe(false);
    expect(new APIError("bad_request", "x", { retryable: true }).retryable).toBe(true);
    expect(new APIError("server", "x").retryable).toBe(true);
  });

  test("keeps the code", () => {
    expect(new APIError("network", "x", { code: "stream_truncated" }).code).toBe(
      "stream_truncated",
    );
  });
});
