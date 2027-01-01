import { APIError, type APIErrorKind } from "./errors";

export const MAX_RETRIES = 3;
export const BASE_DELAY_MS = 500;
export const MAX_BACKOFF_MS = 10_000;
export const JITTER = 0.15;
export const MAX_SERVER_DELAY_MS = 60_000;
export const MANAGE_USAGE_URL = "https://chatgpt.com/settings/usage";
const STREAM_ERROR_MESSAGE = "the model stream reported an error";
const CONTEXT_LENGTH = /context[ _-]?(length|window)/i;

interface PlanErrorRule {
  readonly kind: APIErrorKind;
  readonly retryable: boolean;
  readonly format?: (message: string, param?: string) => string;
}

const PLAN_ERRORS = new Map<string, PlanErrorRule>([
  [
    "insufficient_quota",
    {
      kind: "rate_limit",
      retryable: false,
      format: (msg) =>
        `${msg} (check API billing at https://platform.openai.com/account/billing/overview)`,
    },
  ],
  [
    "subscription_sharing_usage_limit_exceeded",
    {
      kind: "rate_limit",
      retryable: false,
      format: (msg) => `${msg}; manage usage at ${MANAGE_USAGE_URL}`,
    },
  ],
  ["subscription_sharing_user_not_eligible", { kind: "auth", retryable: false }],
  ["subscription_sharing_invalid_user", { kind: "auth", retryable: false }],
  ["subscription_sharing_route_not_supported", { kind: "bad_request", retryable: false }],
  [
    "subscription_sharing_unsupported_capability",
    {
      kind: "bad_request",
      retryable: false,
      format: (msg, param) => (param ? `${msg} (unsupported: ${param})` : msg),
    },
  ],
  ["chatpass_v2_scope_not_authorized", { kind: "auth", retryable: false }],
  ["chatpass_v2_invalid_authorization_context", { kind: "auth", retryable: false }],
]);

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
  const { message, code, param } = parseErrorBody(body);
  const plan = code ? PLAN_ERRORS.get(code) : undefined;
  const defaultKind = isError ? kindFromStatus(status) : "server";
  const defaultRetryable = isError ? shouldRetryHeader(headers) : false;

  return buildAPIError({
    plan,
    defaultKind,
    defaultRetryable,
    rawCode: code,
    rawMessage: message,
    fallbackMessage: statusText || `HTTP ${status}`,
    param,
    status,
    retryAfterMs: plan?.retryable === false ? undefined : retryDelayFromHeaders(headers, now),
  });
}

export function errorFromStreamEvent(error: unknown): APIError {
  if (typeof error === "string") return new APIError("server", error || STREAM_ERROR_MESSAGE);
  if (!isRecord(error)) return new APIError("server", STREAM_ERROR_MESSAGE);

  const rawCode = nonEmptyString(error.code);
  const status = [error.status, error.code].find(isHttpErrorStatus);
  const names = [error.type, error.code].filter((v) => typeof v === "string");
  const defaultKind = status === undefined ? kindFromNames(names) : kindFromStatus(status);

  return buildAPIError({
    plan: rawCode ? PLAN_ERRORS.get(rawCode) : undefined,
    defaultKind,
    rawCode,
    rawMessage: nonEmptyString(error.message),
    fallbackMessage: STREAM_ERROR_MESSAGE,
    param: nonEmptyString(error.param),
    status,
  });
}

function buildAPIError(opts: {
  plan?: PlanErrorRule;
  defaultKind: APIErrorKind;
  defaultRetryable?: boolean;
  rawCode?: string;
  rawMessage?: string;
  fallbackMessage: string;
  param?: string;
  status?: number;
  retryAfterMs?: number;
}): APIError {
  const kind = opts.plan?.kind ?? opts.defaultKind;
  const baseMessage = opts.rawMessage ?? opts.fallbackMessage;
  const message = opts.plan?.format ? opts.plan.format(baseMessage, opts.param) : baseMessage;
  return new APIError(kind, message, {
    status: opts.status,
    retryAfterMs: opts.retryAfterMs,
    code: errorCode(kind, opts.rawCode, opts.rawMessage),
    retryable: opts.plan?.retryable ?? opts.defaultRetryable,
  });
}

export function kindFromStatus(status: number): APIErrorKind {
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

function parseErrorBody(body: string): { message?: string; code?: string; param?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};

  const { error } = parsed;
  if (typeof error === "string") return { message: nonEmptyString(error) };
  if (isRecord(error)) {
    return {
      message: nonEmptyString(error.message),
      code: nonEmptyString(error.code),
      param: nonEmptyString(error.param),
    };
  }
  return { message: nonEmptyString(parsed.detail) };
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
