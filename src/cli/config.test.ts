import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConfigError, defaultConfigPath, loadConfig, parseConfig } from "./config";

const FILE = "/home/u/.config/sift/config.json";
const VALID = { baseUrl: "https://api.example.com/v1", model: "m", apiKeyEnv: "EXAMPLE_KEY" };

function parse(raw: unknown) {
  return parseConfig(raw, FILE);
}

describe("defaultConfigPath", () => {
  test("uses an absolute XDG_CONFIG_HOME", () => {
    expect(defaultConfigPath({ XDG_CONFIG_HOME: "/xdg" })).toBe("/xdg/sift/config.json");
  });

  test("falls back to ~/.config when XDG_CONFIG_HOME is unset, empty or relative", () => {
    const fallback = path.join(os.homedir(), ".config", "sift", "config.json");
    expect(defaultConfigPath({})).toBe(fallback);
    expect(defaultConfigPath({ XDG_CONFIG_HOME: "" })).toBe(fallback);
    expect(defaultConfigPath({ XDG_CONFIG_HOME: "rel/dir" })).toBe(fallback);
  });
});

describe("parseConfig", () => {
  test("a valid config, contextFile defaulting to true, no warnings", () => {
    expect(parse(VALID)).toEqual({ config: { ...VALID, contextFile: true }, warnings: [] });
  });

  test("trims surrounding whitespace on baseUrl, model and apiKeyEnv", () => {
    expect(
      parse({
        baseUrl: "  https://api.example.com/v1  ",
        model: " m ",
        apiKeyEnv: "\tEXAMPLE_KEY\n",
      }),
    ).toEqual({ config: { ...VALID, contextFile: true }, warnings: [] });
  });

  test("contextFile false is kept", () => {
    expect(parse({ ...VALID, contextFile: false }).config.contextFile).toBe(false);
  });

  test("unknown fields are warnings, not errors", () => {
    expect(parse({ ...VALID, modle: "x", temperature: 0 }).warnings).toEqual([
      `${FILE}: unknown field "modle" ignored`,
      `${FILE}: unknown field "temperature" ignored`,
    ]);
  });

  test.each(["baseUrl", "model", "apiKeyEnv"])(
    "a missing %s is an error naming file and field",
    (field) => {
      const { [field as keyof typeof VALID]: _, ...rest } = VALID;
      expect(() => parse(rest)).toThrow(new ConfigError(`${FILE}: ${field} is required`));
    },
  );

  test.each([
    ["model", 3],
    ["model", ""],
    ["baseUrl", "  "],
    ["apiKeyEnv", null],
  ])("%s = %j must be a non-empty string", (field, value) => {
    expect(() => parse({ ...VALID, [field]: value })).toThrow(
      `${FILE}: ${field} must be a non-empty string`,
    );
  });

  test("contextFile must be a boolean", () => {
    expect(() => parse({ ...VALID, contextFile: "no" })).toThrow(
      `${FILE}: contextFile must be true or false`,
    );
  });

  test.each(["1KEY", "MY-KEY", "KEY NAME", "$KEY"])(
    "apiKeyEnv %s is not an env var name",
    (name) => {
      expect(() => parse({ ...VALID, apiKeyEnv: name })).toThrow(
        `${FILE}: apiKeyEnv must be an environment variable name`,
      );
    },
  );

  test.each([[[]], ["text"], [null], [3]])("%j is not an object", (raw) => {
    expect(() => parse(raw)).toThrow(`${FILE}: must be a JSON object`);
  });

  test.each([
    "https://api.openai.com/v1",
    "http://localhost:8080/v1",
    "http://127.0.0.1:11434/v1",
    "http://[::1]:8000/v1",
  ])("baseUrl %s is allowed", (baseUrl) => {
    expect(parse({ ...VALID, baseUrl }).config).toMatchObject({ baseUrl });
  });

  test.each([
    "http://api.example.com/v1",
    "http://192.168.1.5:8000/v1",
    "http://localhost.evil.com/v1",
    "ftp://example.com",
  ])("baseUrl %s is rejected for not using https", (baseUrl) => {
    expect(() => parse({ ...VALID, baseUrl })).toThrow(
      `${FILE}: baseUrl must use https (plain http is allowed only for localhost, 127.0.0.1 and [::1])`,
    );
  });

  test("baseUrl with a user name or password is rejected without echoing it", () => {
    for (const baseUrl of ["https://user:secret@example.com/v1", "https://token@example.com/v1"]) {
      let message = "";
      try {
        parse({ ...VALID, baseUrl });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toBe(`${FILE}: baseUrl must not contain a user name or password`);
    }
  });

  test.each([
    "https://api.example.com/v1?api-version=2024",
    "https://api.example.com/v1?",
    "https://api.example.com/v1#section",
    "https://api.example.com/v1#",
  ])("baseUrl %s is rejected for query string or fragment", (baseUrl) => {
    expect(() => parse({ ...VALID, baseUrl })).toThrow(
      `${FILE}: baseUrl must not contain a query string or fragment`,
    );
  });

  test("a baseUrl that is not a URL is rejected", () => {
    expect(() => parse({ ...VALID, baseUrl: "api.example.com" })).toThrow(
      `${FILE}: baseUrl is not a valid URL`,
    );
  });
});

describe("loadConfig", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "sift-config-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("reads and validates a file", async () => {
    const file = path.join(dir, "config.json");
    await writeFile(file, JSON.stringify(VALID));
    expect((await loadConfig(file)).config.model).toBe("m");
  });

  test("a missing file says how to create it", async () => {
    const file = path.join(dir, "nope.json");
    await expect(loadConfig(file)).rejects.toThrow(
      `no config file at ${file}\nFor a ChatGPT plan, sign in with sift login if needed and use { "provider": "chatgpt", "model": "<model>" }.\nFor an API key, set baseUrl, model and apiKeyEnv.`,
    );
  });

  test("invalid JSON names the file", async () => {
    const file = path.join(dir, "config.json");
    await writeFile(file, "{ baseUrl: ");
    await expect(loadConfig(file)).rejects.toThrow(`${file}: not valid JSON: `);
  });

  test("an unreadable file is a ConfigError with the errno", async () => {
    if (process.getuid?.() === 0) return;
    const file = path.join(dir, "config.json");
    await writeFile(file, JSON.stringify(VALID));
    await chmod(file, 0o000);
    await expect(loadConfig(file)).rejects.toThrow(`cannot read ${file}: EACCES`);
  });
});
