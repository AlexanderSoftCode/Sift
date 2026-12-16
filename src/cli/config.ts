import os from "node:os";
import path from "node:path";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KNOWN_FIELDS = new Set(["provider", "baseUrl", "model", "apiKeyEnv", "contextFile"]);

export class ConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConfigError";
  }
}

export interface ApiKeyConfig {
  readonly provider?: undefined;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKeyEnv: string;
  readonly contextFile: boolean;
}

export interface ChatGPTConfig {
  readonly provider: "chatgpt";
  readonly model: string;
  readonly contextFile: boolean;
}

export type Config = ApiKeyConfig | ChatGPTConfig;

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
        `no config file at ${file}\nFor a ChatGPT plan, sign in with sift login if needed and use { "provider": "chatgpt", "model": "<model>" }.\nFor an API key, set baseUrl, model and apiKeyEnv.`,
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
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`${file}: must be a JSON object`);
  }
  const fields = raw as Record<string, unknown>;
  const warnings = Object.keys(fields)
    .filter((key) => !KNOWN_FIELDS.has(key))
    .map((key) => `${file}: unknown field ${JSON.stringify(key)} ignored`);

  const provider = fields.provider;
  if (provider === "chatgpt") {
    const model = requiredString(fields, "model", file);
    const contextFile = contextFileField(fields, file);
    for (const key of ["baseUrl", "apiKeyEnv"]) {
      if (key in fields) warnings.push(`${file}: ${key} is ignored with "provider": "chatgpt"`);
    }
    return { config: { provider, model, contextFile }, warnings };
  }
  if (provider !== undefined) {
    throw new ConfigError(`${file}: provider must be "chatgpt" or left out`);
  }

  const baseUrl = requiredString(fields, "baseUrl", file);
  checkBaseUrl(baseUrl, file);
  const model = requiredString(fields, "model", file);
  const apiKeyEnv = requiredString(fields, "apiKeyEnv", file);
  if (!ENV_NAME.test(apiKeyEnv)) {
    throw new ConfigError(`${file}: apiKeyEnv must be an environment variable name`);
  }
  const contextFile = contextFileField(fields, file);
  return { config: { baseUrl, model, apiKeyEnv, contextFile }, warnings };
}

function contextFileField(fields: Record<string, unknown>, file: string): boolean {
  const contextFile = fields.contextFile ?? true;
  if (typeof contextFile !== "boolean") {
    throw new ConfigError(`${file}: contextFile must be true or false`);
  }
  return contextFile;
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
