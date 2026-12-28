import os from "node:os";
import path from "node:path";
import { DEFAULT_MAX_RUN_TOKENS, DEFAULT_MAX_TURNS } from "../agent/loop";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KNOWN_FIELDS = new Set([
  "provider",
  "providers",
  "model",
  "contextFile",
  "maxTurns",
  "maxRunTokens",
]);
const MAX_TURNS_CAP = 1000;
const MAX_RUN_TOKENS_CAP = 100_000_000;

export class ConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConfigError";
  }
}

export interface ProviderConfig {
  readonly baseUrl: string;
  readonly apiKeyEnv: string;
}
export interface Config {
  readonly provider: string;
  readonly model: string;
  readonly providers: Readonly<Record<string, ProviderConfig>>;
  readonly contextFile: boolean;
  readonly maxTurns: number;
  readonly maxRunTokens: number;
}
export const API_EXAMPLE =
  '{ "provider": "openai", "model": "<model>", "providers": { "openai": { "baseUrl": "https://api.openai.com/v1", "apiKeyEnv": "OPENAI_API_KEY" } } }';

export interface LoadedConfig {
  readonly config: Config;
  readonly warnings: readonly string[];
}

export function defaultConfigPath(env: Readonly<Record<string, string | undefined>>): string {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "sift", "config.json");
}

export async function loadConfig(file: string): Promise<LoadedConfig> {
  let text: string;
  try {
    text = await Bun.file(file).text();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new ConfigError(
        `no config file at ${file}\nFor a ChatGPT plan, sign in with sift login if needed and use { "provider": "chatgpt", "model": "<model>" }.\nFor an API key, use ${API_EXAMPLE}.`,
        { cause: err },
      );
    }
    throw new ConfigError(`cannot read ${file}: ${code ?? String(err)}`, { cause: err });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`${file}: not valid JSON: ${(err as Error).message}`, { cause: err });
  }
  return parseConfig(raw, file);
}

export function parseConfig(raw: unknown, file: string): LoadedConfig {
  if (!isObject(raw)) {
    throw new ConfigError(`${file}: must be a JSON object`);
  }
  const fields = raw;
  const legacy = ["baseUrl", "apiKeyEnv"].filter((key) => Object.hasOwn(fields, key));
  if (fields.provider === undefined && legacy.length)
    throw new ConfigError(`${file}: old API-key config format. Use ${API_EXAMPLE}`);
  const provider = requiredString(fields, "provider", file);
  const warnings: string[] = [];
  for (const key of Object.keys(fields)) {
    if (provider === "chatgpt" && legacy.includes(key))
      warnings.push(`${file}: ${key} is ignored with "provider": "chatgpt"`);
    else if (!KNOWN_FIELDS.has(key))
      warnings.push(`${file}: unknown field ${JSON.stringify(key)} ignored`);
  }
  const entries = fields.providers === undefined ? {} : fields.providers;
  if (!isObject(entries)) throw new ConfigError(`${file}: providers must be a JSON object`);
  const providers: Record<string, ProviderConfig> = {};
  for (const [name, entry] of Object.entries(entries)) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name))
      throw new ConfigError(`${file}: invalid provider name ${JSON.stringify(name)}`);
    if (name === "chatgpt")
      throw new ConfigError(`${file}: chatgpt is built in and cannot be redefined`);
    const location = `${file}: providers.${name}`;
    if (!isObject(entry)) throw new ConfigError(`${location} must be a JSON object`);
    const baseUrl = requiredString(entry, "baseUrl", location);
    checkBaseUrl(baseUrl, location);
    const apiKeyEnv = requiredString(entry, "apiKeyEnv", location);
    if (!ENV_NAME.test(apiKeyEnv))
      throw new ConfigError(`${location}: apiKeyEnv must be an environment variable name`);
    for (const key of Object.keys(entry))
      if (key !== "baseUrl" && key !== "apiKeyEnv")
        warnings.push(`${location}: unknown field ${JSON.stringify(key)} ignored`);
    providers[name] = { baseUrl, apiKeyEnv };
  }
  if (provider !== "chatgpt" && !Object.hasOwn(providers, provider))
    throw new ConfigError(
      `${file}: unknown provider ${JSON.stringify(provider)}. Known providers: ${[...Object.keys(providers), "chatgpt"].join(", ")}`,
    );
  return {
    config: {
      provider,
      providers,
      model: requiredString(fields, "model", file),
      contextFile: contextFileField(fields, file),
      maxTurns: limitField(fields, "maxTurns", DEFAULT_MAX_TURNS, MAX_TURNS_CAP, file),
      maxRunTokens: limitField(
        fields,
        "maxRunTokens",
        DEFAULT_MAX_RUN_TOKENS,
        MAX_RUN_TOKENS_CAP,
        file,
      ),
    },
    warnings,
  };
}
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function contextFileField(fields: Record<string, unknown>, file: string): boolean {
  const contextFile = fields.contextFile ?? true;
  if (typeof contextFile !== "boolean") {
    throw new ConfigError(`${file}: contextFile must be true or false`);
  }
  return contextFile;
}

function limitField(
  fields: Record<string, unknown>,
  name: "maxTurns" | "maxRunTokens",
  fallback: number,
  max: number,
  file: string,
): number {
  const { [name]: value = fallback } = fields;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new ConfigError(`${file}: ${name} must be a whole number from 1 to ${max}`);
  }
  return value;
}

function requiredString(fields: Record<string, unknown>, name: string, file: string): string {
  const value = fields[name];
  if (value === undefined) throw new ConfigError(`${file}: ${name} is required`);
  if (typeof value !== "string") {
    throw new ConfigError(`${file}: ${name} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new ConfigError(`${file}: ${name} must be a non-empty string`);
  }
  return trimmed;
}

function checkBaseUrl(baseUrl: string, file: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ConfigError(`${file}: baseUrl is not a valid URL`);
  }
  if (url.username || url.password) {
    throw new ConfigError(`${file}: baseUrl must not contain a user name or password`);
  }
  if (url.search || url.hash || baseUrl.includes("?") || baseUrl.includes("#")) {
    throw new ConfigError(`${file}: baseUrl must not contain a query string or fragment`);
  }
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return;
  throw new ConfigError(
    `${file}: baseUrl must use https (plain http is allowed only for localhost, 127.0.0.1 and [::1])`,
  );
}
