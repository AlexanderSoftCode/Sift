import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { tempDir } from "./fake_auth";
import {
  AUTH_FILE,
  type AuthState,
  defaultAuthDir,
  loadAuth,
  newAuthState,
  saveAuth,
} from "./store";

const STATE: AuthState = {
  version: 1,
  hostId: "urn:uuid:00000000-0000-4000-8000-000000000000",
  clientId: "oaiapp_x",
  account: { sub: "user-1", email: "dev@example.com" },
  tokens: { access: "a", refresh: "r", expiresAt: 1, scope: "openid" },
  noticeShown: false,
};

describe("paths and defaults", () => {
  test("uses an absolute XDG_CONFIG_HOME, else ~/.config", () => {
    expect(defaultAuthDir({ XDG_CONFIG_HOME: "/x/cfg" })).toBe("/x/cfg/sift");
    expect(defaultAuthDir({ XDG_CONFIG_HOME: "rel" })).toBe(
      path.join(os.homedir(), ".config", "sift"),
    );
    expect(defaultAuthDir({})).toBe(path.join(os.homedir(), ".config", "sift"));
  });

  test("a new state has a UUID host id and no sign-in", () => {
    const state = newAuthState();
    expect(state.hostId).toMatch(
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(state).toEqual({ version: 1, hostId: state.hostId, noticeShown: false });
    expect(newAuthState().hostId).not.toBe(state.hostId);
  });
});

describe("load and save", () => {
  test("a missing directory or file loads as undefined", () => {
    const dir = tempDir();
    expect(loadAuth(dir)).toBeUndefined();
    mkdirSync(dir, { mode: 0o700 });
    expect(loadAuth(dir)).toBeUndefined();
  });

  test("saving creates a 0700 directory and a 0600 file that loads back", () => {
    const dir = tempDir();
    saveAuth(dir, STATE);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(dir, AUTH_FILE)).mode & 0o777).toBe(0o600);
    expect(loadAuth(dir)).toEqual(STATE);
    expect(readFileSync(path.join(dir, AUTH_FILE), "utf8")).toBe(
      `${JSON.stringify(STATE, null, 2)}\n`,
    );
    expect(readdirSync(dir)).toEqual([AUTH_FILE]);
  });

  test("an existing 0755 directory is accepted", () => {
    const dir = tempDir();
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    saveAuth(dir, STATE);
    expect(loadAuth(dir)).toEqual(STATE);
  });

  test("a failed rename leaves no temp file", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, AUTH_FILE), { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    expect(() => saveAuth(dir, STATE)).toThrow();
    expect(readdirSync(dir)).toEqual([AUTH_FILE]);
  });
});

describe("refusals", () => {
  function saved(): string {
    const dir = tempDir();
    saveAuth(dir, STATE);
    return dir;
  }

  test("a file readable by others", () => {
    const dir = saved();
    const file = path.join(dir, AUTH_FILE);
    chmodSync(file, 0o640);
    expect(() => loadAuth(dir)).toThrow(
      `${file} is readable by other users; run: chmod 600 ${file}`,
    );
  });

  test("a symlinked file", () => {
    const dir = saved();
    const file = path.join(dir, AUTH_FILE);
    const elsewhere = path.join(dir, "real.json");
    writeFileSync(elsewhere, readFileSync(file), { mode: 0o600 });
    const { rmSync } = require("node:fs") as typeof import("node:fs");
    rmSync(file);
    symlinkSync(elsewhere, file);
    expect(() => loadAuth(dir)).toThrow(`${file} is a symlink; delete it and run \`sift login\``);
  });

  test("a file that is not a regular file", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, AUTH_FILE), { recursive: true });
    chmodSync(dir, 0o700);
    expect(() => loadAuth(dir)).toThrow(`${path.join(dir, AUTH_FILE)} is not a regular file`);
  });

  test("a directory owned by someone else", () => {
    const dir = saved();
    const uid = (process.getuid?.() ?? 0) + 1;
    expect(() => loadAuth(dir, { uid })).toThrow(`${dir} is not owned by you`);
    expect(() => saveAuth(dir, STATE, { uid })).toThrow(`${dir} is not owned by you`);
  });

  test("a directory writable by others", () => {
    const dir = saved();
    chmodSync(dir, 0o777);
    expect(() => loadAuth(dir)).toThrow(
      `${dir} is writable by other users; run: chmod go-w ${dir}`,
    );
    expect(() => saveAuth(dir, STATE)).toThrow(`${dir} is writable by other users`);
  });

  test("a symlinked directory", () => {
    const real = saved();
    const link = path.join(path.dirname(real), "link");
    symlinkSync(real, link);
    expect(() => loadAuth(link)).toThrow(
      `${link} is a symlink; Sift keeps the ChatGPT sign-in only in a real directory`,
    );
  });

  test.each([
    ["not JSON", "{oops"],
    ["the wrong version", JSON.stringify({ ...STATE, version: 2 })],
    ["a missing host id", JSON.stringify({ ...STATE, hostId: undefined })],
    ["a bad token field", JSON.stringify({ ...STATE, tokens: { access: "a" } })],
  ])("a file with %s", (_, text) => {
    const dir = saved();
    const file = path.join(dir, AUTH_FILE);
    writeFileSync(file, text, { mode: 0o600 });
    expect(() => loadAuth(dir)).toThrow(
      `${file} is not a valid Sift sign-in file; delete it and run \`sift login\``,
    );
  });
});
