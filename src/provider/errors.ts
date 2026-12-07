export type APIErrorKind =
  // retry with backoff here
  | "rate_limit"
  | "server"
  | "timeout"
  | "network"
  // give up immediately
  | "auth"
  | "bad_request"
  | "not_found"
  | "cancelled";

export class APIError extends Error {
  readonly kind: APIErrorKind;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly code?: string;

  private readonly retryOverride?: boolean;
  constructor(
    kind: APIErrorKind,
    message: string,
    options?: {
      status?: number;
      retryAfterMs?: number;
      cause?: unknown;
      code?: string;
      retryable?: boolean;
    },
  ) {
    super(message, { cause: options?.cause });
    this.name = "APIError";
    this.kind = kind;
    this.status = options?.status;
    this.retryAfterMs = options?.retryAfterMs;
    this.code = options?.code;
    this.retryOverride = options?.retryable;
  }

  get retryable(): boolean {
    return this.retryOverride ?? isRetryable(this.kind);
  }
}

function isRetryable(kind: APIErrorKind): boolean {
  switch (kind) {
    case "rate_limit":
    case "server":
    case "timeout":
    case "network":
      return true;

    case "auth":
    case "bad_request":
    case "not_found":
    case "cancelled":
      return false;
  }
}
