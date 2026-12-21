import path from "node:path";
import { AuthClient, hasPlanScope, tokensFrom } from "./client";
import { AuthError } from "./errors";
import { type LockOptions, withFileLock } from "./lock";
import {
  type AuthState,
  defaultAuthDir,
  LOCK_FILE,
  loadAuth,
  saveAuth,
  type Tokens,
} from "./store";

export const REFRESH_MARGIN_MS = 5 * 60_000;

export const TERMINAL_REFRESH_ERRORS: ReadonlySet<string> = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

export const NOT_SIGNED_IN = "not signed in to ChatGPT; run `sift login`";
export const SIGNED_OUT = "your ChatGPT sign-in has expired or was revoked; run `sift login`";
export const NO_PLAN_SCOPE =
  "your ChatGPT sign-in did not grant plan usage; run `sift login` again and allow it";

export type SignedIn = AuthState & { readonly clientId: string; readonly tokens: Tokens };

export function isSignedIn(state: AuthState | undefined): state is SignedIn {
  return !!state?.clientId && !!state?.tokens;
}

function needsNotice(state: AuthState | undefined): state is SignedIn {
  return isSignedIn(state) && !state.noticeShown;
}

export async function claimPlanNotice(dir: string, lock?: LockOptions): Promise<boolean> {
  if (!needsNotice(loadAuth(dir))) return false;

  return withFileLock(
    path.join(dir, LOCK_FILE),
    async () => {
      const state = loadAuth(dir);
      if (!needsNotice(state)) return false;
      saveAuth(dir, { ...state, noticeShown: true });
      return true;
    },
    lock,
  );
}

export interface SessionOptions {
  readonly dir?: string;
  readonly client?: AuthClient;
  readonly lock?: LockOptions;
  readonly uid?: number;
  readonly onTokens?: (tokens: Tokens) => void;
}

export class ChatGPTSession {
  private lastAccess?: string;
  private readonly dir: string;
  private readonly client: AuthClient;

  constructor(private readonly opts: SessionOptions = {}) {
    this.dir = opts.dir ?? defaultAuthDir();
    this.client = opts.client ?? new AuthClient();
  }

  /** Validate the stored sign-in for startup and redaction without refreshing it. */
  currentAccessToken(): string {
    const { tokens } = usable(this.load());
    this.opts.onTokens?.(tokens);
    return tokens.access;
  }

  async getAccessToken(
    opts: { readonly force?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<string> {
    const { tokens } = usable(this.load());
    if (!opts.force && tokens.expiresAt - this.client.now() > REFRESH_MARGIN_MS) {
      this.opts.onTokens?.(tokens);
      this.lastAccess = tokens.access;
      return tokens.access;
    }
    const rejected = opts.force ? (this.lastAccess ?? tokens.access) : undefined;
    const access = await this.refresh(rejected, opts.signal);
    this.lastAccess = access;
    return access;
  }

  private load(): AuthState | undefined {
    return loadAuth(this.dir, { uid: this.opts.uid });
  }

  private refresh(rejected: string | undefined, signal?: AbortSignal): Promise<string> {
    const signals = [this.opts.lock?.signal, signal].filter((s) => s !== undefined);
    return withFileLock(
      path.join(this.dir, LOCK_FILE),
      async () => {
        const state = usable(this.load());
        const { tokens } = state;
        if (rejected === undefined) {
          if (tokens.expiresAt - this.client.now() > REFRESH_MARGIN_MS) {
            this.opts.onTokens?.(tokens);
            return tokens.access;
          }
        } else if (tokens.access !== rejected) {
          this.opts.onTokens?.(tokens);
          return tokens.access;
        }
        return this.exchange(state);
      },
      { ...this.opts.lock, signal: signals.length > 0 ? AbortSignal.any(signals) : undefined },
    );
  }

  private async exchange(state: SignedIn): Promise<string> {
    const { client } = this;
    // No signal: an abort after the request is sent could lose the rotated refresh token.
    const reply = await client.postForm(client.endpoints.tokenUrl, {
      grant_type: "refresh_token",
      client_id: state.clientId,
      refresh_token: state.tokens.refresh,
      resource: client.endpoints.resource,
    });
    const error = typeof reply.body?.error === "string" ? reply.body.error : undefined;
    if (error !== undefined && TERMINAL_REFRESH_ERRORS.has(error)) {
      const { tokens: _, ...rest } = state;
      saveAuth(this.dir, rest, { uid: this.opts.uid });
      throw new AuthError(SIGNED_OUT);
    }
    const tokens = reply.ok ? tokensFrom(reply.body, client.now(), state.tokens) : undefined;
    if (tokens === undefined) {
      throw new AuthError(
        `could not refresh the ChatGPT sign-in: ${error ?? `HTTP ${reply.status}`}`,
      );
    }
    saveAuth(this.dir, { ...state, tokens }, { uid: this.opts.uid });
    this.opts.onTokens?.(tokens);
    if (!hasPlanScope(tokens.scope)) throw new AuthError(NO_PLAN_SCOPE);
    return tokens.access;
  }
}

function usable(state: AuthState | undefined): SignedIn {
  if (!isSignedIn(state)) throw new AuthError(NOT_SIGNED_IN);
  if (!hasPlanScope(state.tokens.scope)) throw new AuthError(NO_PLAN_SCOPE);
  return state;
}
