import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { AuthError } from "./errors";
export const AUTH_FILE = "auth.json";
export const LOCK_FILE = "auth.json.lock";

const Tokens = z.object({
  access: z.string().min(1),
  refresh: z.string().min(1),
  expiresAt: z.number(),
  scope: z.string(),
});

const AuthState = z.object({
  version: z.literal(1),
  hostId: z.string().min(1),
  clientId: z.string().min(1).optional(),
  account: z.object({ sub: z.string().min(1), email: z.string().min(1).optional() }).optional(),
  tokens: Tokens.optional(),
  noticeShown: z.boolean(),
});

export type AuthState = z.infer<typeof AuthState>;
export type Tokens = z.infer<typeof Tokens>;
interface StoreOptions {
  readonly uid?: number;
}
export function defaultAuthDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "sift");
}

export function newAuthState(): AuthState {
  return {
    version: 1,
    hostId: `urn:uuid:${crypto.randomUUID()}`,
    noticeShown: false,
  };
}

export function loadAuth(dir: string, options: StoreOptions = {}): AuthState | undefined {
  if (!checkedDirExists(dir, options)) return undefined;
  const file = path.join(dir, AUTH_FILE);
  let fd: number;
  try {
    // A FIFO in place of auth.json must not block startup before the regular-file check.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") {
      throw new AuthError(`${file} is a symlink; delete it and run \`sift login\``, { cause: err });
    }
    throw err;
  }

  let text: string;
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new AuthError(`${file} is not a regular file`);
    if ((info.mode & 0o077) !== 0) {
      throw new AuthError(`${file} is readable by other users; run: chmod 600 ${file}`);
    }
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = undefined;
  }
  const parsed = AuthState.safeParse(raw);
  if (!parsed.success) {
    throw new AuthError(
      `${file} is not a valid Sift sign-in file; delete it and run \`sift login\``,
    );
  }
  return parsed.data;
}

export function saveAuth(dir: string, state: AuthState, options: StoreOptions = {}): void {
  if (!checkedDirExists(dir, options)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmp = path.join(dir, `${AUTH_FILE}.${crypto.randomUUID()}.tmp`);
  const text = `${JSON.stringify(state, null, 2)}\n`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path.join(dir, AUTH_FILE));
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
function checkedDirExists(dir: string, options: StoreOptions): boolean {
  let info: ReturnType<typeof lstatSync>;
  const uid = options.uid ?? process.getuid?.();
  try {
    info = lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
  if (info.isSymbolicLink()) {
    throw new AuthError(
      `${dir} is a symlink; Sift keeps the ChatGPT sign-in only in a real directory`,
    );
  }
  if (!info.isDirectory()) throw new AuthError(`${dir} is not a directory`);
  if (uid !== undefined && info.uid !== uid) {
    throw new AuthError(`${dir} is not owned by you`);
  }
  if ((info.mode & 0o022) !== 0) {
    throw new AuthError(`${dir} is writable by other users; run: chmod go-w ${dir}`);
  }
  return true;
}
