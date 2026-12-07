import { APIError, type APIErrorKind } from "./errors";

export const MAX_RETRIES = 3;
export const BASE_DELAY_MS = 500;
export const MAX_BACKOFF_MS = 10_000;
export const JITTER = 0.15;
export const MAX_SERVER_DELAY_MS = 60_000;

const STREAM_ERROR_MESSAGE = "the model stream reported an error";
const CONTEXT_LENGTH = /context[ _-]?(length|window)/i;

export function backoffDelay(retry: number, random: () => number): number {
  const base = Math.min(BASE_DELAY_MS * 2 ** (retry - 1), MAX_BACKOFF_MS);
  return base * (1 + JITTER * (2 * random() - 1));
}

export function retryDelayFromHeaders(headers: Headers, now: number): number | undefined {
  const ms = Number(headers.get("retry-after-ms") ?? "");
  if (Number.isFinite(ms) && ms > 0) return ms;

  const value = headers.get("retry-after")?.trim();
  if (!value) return undefined;

  const seconds = Number(value);
  if (!Number.isNaN(seconds)) {
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  }

  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function errorFromResponse(
  status: number,
  statusText: string,
  headers: Headers,
  body: string,
  now: number,
): APIError {
  const isError = status >= 400;
  const kind = isError ? kindFromStatus(status) : "server";
  const { message, code } = parseErrorBody(body);

  return new APIError(kind, message ?? (statusText || `HTTP ${status}`), {
    status,
    retryAfterMs: retryDelayFromHeaders(headers, now),
    code: errorCode(kind, code, message),
    retryable: isError ? shouldRetryHeader(headers) : false,
  });
}

export function errorFromStreamEvent(error: unknown): APIError {
  if (typeof error === "string") return new APIError("server", error || STREAM_ERROR_MESSAGE);
  if (!isRecord(error)) return new APIError("server", STREAM_ERROR_MESSAGE);

  const status = [error.status, error.code].find(isHttpErrorStatus);
  const names = [error.type, error.code].filter((v) => typeof v === "string");
  const kind = status === undefined ? kindFromNames(names) : kindFromStatus(status);
  const message = nonEmptyString(error.message);

  return new APIError(kind, message ?? STREAM_ERROR_MESSAGE, {
    status,
    code: errorCode(kind, nonEmptyString(error.code), message),
  });
}

function kindFromStatus(status: number): APIErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 408) return "timeout";
  if (status === 409 || status >= 500) return "server";
  if (status === 429) return "rate_limit";
  return "bad_request";
}

function kindFromNames(names: readonly string[]): APIErrorKind {
  const text = names.join(" ").toLowerCase();
  if (text.includes("timeout")) return "timeout";
  if (text.includes("rate_limit")) return "rate_limit";
  if (/auth|api_key|permission/.test(text)) return "auth";
  if (text.includes("not_found")) return "not_found";
  if (text.includes("invalid_request") || text.includes("context_length")) return "bad_request";
  return "server";
}

function errorCode(
  kind: APIErrorKind,
  code: string | undefined,
  message: string | undefined,
): string | undefined {
  if (kind !== "bad_request") return code;
  const isContextLength =
    code === "context_length_exceeded" || (message !== undefined && CONTEXT_LENGTH.test(message));
  return isContextLength ? "context_length" : code;
}

function shouldRetryHeader(headers: Headers): boolean | undefined {
  const value = headers.get("x-should-retry")?.toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function parseErrorBody(body: string): { message?: string; code?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};

  const { error } = parsed;
  if (typeof error === "string") return { message: nonEmptyString(error) };
  if (!isRecord(error)) return {};
  return { message: nonEmptyString(error.message), code: nonEmptyString(error.code) };
}

function isHttpErrorStatus(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 400 && (value as number) <= 599;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
