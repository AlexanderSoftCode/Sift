import { realpathSync } from "node:fs";
import path from "node:path";
import { AuthClient } from "../auth/client";
import { AuthError } from "../auth/errors";
import { ChatGPTSession, claimPlanNotice } from "../auth/session";
import { defaultAuthDir, loadAuth } from "../auth/store";
import { bundled } from "../provider/effort";
import { APIError } from "../provider/errors";
import { listModels, type ModelInfo } from "../provider/models";
import { type FetchLike, OpenAICompatProvider } from "../provider/openai";
import { ResponsesProvider } from "../provider/responses";
import { MANAGE_USAGE_URL } from "../provider/retry";
import type { Provider } from "../provider/types";
import { type Config, ConfigError } from "./config";
import type { Output } from "./output";

export const CHATGPT_BASE_URL = "https://api.openai.com/v1";
export const PLAN_NOTICE = `using your ChatGPT plan; usage limits apply, manage them at ${MANAGE_USAGE_URL}`;
export const WINDOWS_CHATGPT_UNAVAILABLE = "ChatGPT sign-in is unavailable on Windows";
const NON_CHAT_MODEL = /^(text-embedding-|tts-|dall-e-|whisper-|gpt-image-|omni-moderation-)/;

export type ProviderSettings = { readonly effort?: string } & (
  | { readonly baseUrl: string; readonly model: string; readonly apiKey: string }
  | {
      readonly provider: "chatgpt";
      readonly model: string;
      readonly getApiKey: ChatGPTSession["getAccessToken"];
    }
);

export interface Selection {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
}
interface Options {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly root: string;
  readonly configPath: string;
  readonly out: Output;
  readonly client?: AuthClient;
  readonly fetch?: FetchLike;
  readonly createProvider?: (settings: ProviderSettings) => Provider;
}

export class ProviderSet {
  readonly credentialEnvNames: readonly string[];
  private readonly keys = new Map<string, string>();
  private readonly dir: string;
  private readonly chat: ChatGPTSession;
  constructor(
    private readonly config: Config,
    private readonly opts: Options,
  ) {
    this.credentialEnvNames = Object.values(config.providers).map((entry) => entry.apiKeyEnv);
    for (const [name, entry] of Object.entries(config.providers)) {
      const key = opts.env[entry.apiKeyEnv]?.trim();
      if (key) {
        this.keys.set(name, key);
        opts.out.redact(key);
      }
    }
    this.dir = defaultAuthDir(opts.env);
    if (contains(opts.root, this.dir)) {
      throw new ConfigError(
        `the workspace ${opts.root} contains the ChatGPT sign-in (${this.dir}); start sift in a project directory so its tools cannot read it`,
      );
    }
    try {
      const tokens = loadAuth(this.dir)?.tokens;
      if (tokens) {
        opts.out.redact(tokens.access);
        opts.out.redact(tokens.refresh);
      }
    } catch (err) {
      // An unusable sign-in is reported only when checking ChatGPT.
      if (!(err instanceof AuthError) && !isFileError(err)) throw err;
    }
    this.chat = new ChatGPTSession({
      dir: this.dir,
      client: opts.client ?? new AuthClient(),
      onTokens: (tokens) => {
        opts.out.redact(tokens.access);
        opts.out.redact(tokens.refresh);
      },
    });
  }

  private check(name: string) {
    if (name !== "chatgpt") {
      if (!Object.hasOwn(this.config.providers, name))
        throw new ConfigError(
          `unknown provider ${JSON.stringify(name)} (known: ${[...Object.keys(this.config.providers), "chatgpt"].join(", ")})`,
        );
      if (!this.keys.has(name))
        throw new ConfigError(
          `${this.config.providers[name]?.apiKeyEnv} is not set; it should hold the API key (apiKeyEnv in ${this.opts.configPath})`,
        );
      return;
    }
    if (process.platform === "win32") throw new ConfigError(WINDOWS_CHATGPT_UNAVAILABLE);
    try {
      this.chat.currentAccessToken();
    } catch (err) {
      if (err instanceof AuthError) throw new ConfigError(err.message, { cause: err });
      if (isFileError(err))
        throw new ConfigError(`cannot read ChatGPT sign-in: ${err.code}`, { cause: err });
      throw err;
    }
  }

  list() {
    return [...Object.keys(this.config.providers), "chatgpt"].map((name) => {
      try {
        this.check(name);
        return { name, ready: true as const };
      } catch (err) {
        if (err instanceof ConfigError) return { name, ready: false as const, reason: err.message };
        throw err;
      }
    });
  }

  async activate(name: string): Promise<string | undefined> {
    this.check(name);
    if (name !== "chatgpt") return;
    try {
      return (await claimPlanNotice(this.dir)) ? PLAN_NOTICE : undefined;
    } catch (err) {
      if (err instanceof AuthError) throw new ConfigError(err.message, { cause: err });
      throw err;
    }
  }

  private readonly token: ChatGPTSession["getAccessToken"] = async (request) => {
    try {
      return await this.chat.getAccessToken(request);
    } catch (err) {
      if (err instanceof AuthError) throw new APIError("auth", err.message, { cause: err });
      throw err;
    }
  };
  private credentials(provider: string) {
    this.check(provider);

    if (provider === "chatgpt") return { provider: "chatgpt" as const, getApiKey: this.token };
    const entry = this.config.providers[provider];
    const apiKey = this.keys.get(provider);
    if (!entry || !apiKey) throw new ConfigError("provider unavailable");
    return { baseUrl: entry.baseUrl, apiKey };
  }

  create(selection: Selection): Provider {
    const { provider, model, effort } = selection;
    const settings: ProviderSettings = {
      ...this.credentials(provider),
      model,
      ...(effort !== undefined ? { effort } : {}),
    };
    if (this.opts.createProvider) return this.opts.createProvider(settings);
    return "provider" in settings
      ? new ResponsesProvider({ ...settings, baseUrl: CHATGPT_BASE_URL, fetch: this.opts.fetch })
      : new OpenAICompatProvider({
          baseUrl: settings.baseUrl,
          model: settings.model,
          fetch: this.opts.fetch,
          effort: settings.effort,
          getApiKey: () => settings.apiKey,
        });
  }

  metadata(provider: string, id: string): ModelInfo {
    if (provider === "chatgpt") {
      const efforts = bundled(id, CHATGPT_BASE_URL)?.efforts;
      return efforts ? { id, efforts } : { id };
    }
    const url = this.config.providers[provider]?.baseUrl;
    return { id, ...(url ? bundled(id, url) : {}) };
  }
  async listModels(provider: string, signal: AbortSignal): Promise<readonly ModelInfo[]> {
    const settings = this.credentials(provider);
    const opts =
      settings.provider === "chatgpt"
        ? { baseUrl: CHATGPT_BASE_URL, getApiKey: settings.getApiKey }
        : { baseUrl: settings.baseUrl, getApiKey: () => settings.apiKey };
    const models = await listModels({ ...opts, fetch: this.opts.fetch }, signal);
    const seen = new Set<string>();
    const out: ModelInfo[] = [];
    for (const model of models) {
      if (seen.has(model.id) || NON_CHAT_MODEL.test(model.id)) continue;
      seen.add(model.id);
      const fallback = bundled(model.id, opts.baseUrl);
      const contextWindow =
        model.contextWindow ??
        (settings.provider === "chatgpt" ? undefined : fallback?.contextWindow);
      const efforts = model.efforts ?? fallback?.efforts;
      out.push({
        ...model,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(efforts !== undefined ? { efforts } : {}),
      });
    }
    return out;
  }
}

function isFileError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err && typeof err.code === "string" && "syscall" in err;
}

function contains(root: string, dir: string): boolean {
  const rel = path.relative(realPathOrAncestor(root), realPathOrAncestor(dir));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realPathOrAncestor(p: string): string {
  const missing: string[] = [];
  let current = path.resolve(p);
  for (;;) {
    try {
      return path.join(realpathSync(current), ...missing);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const parent = path.dirname(current);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === current) return path.resolve(p);
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

export type { ModelInfo };
