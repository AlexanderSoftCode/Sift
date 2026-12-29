import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";

export function runsDir(env: Readonly<Record<string, string | undefined>>) {
  const xdg = env.XDG_STATE_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".local", "state");
  return path.join(base, "sift", "runs");
}

export function logPath(rel: string, sep: string = path.sep) {
  return rel.replaceAll(sep, "/");
}

export function runId(startedAt: string) {
  const stamp = startedAt.replace(/[-:]/g, "").replace(/[T.]/g, "-").slice(0, -1);
  return `${stamp}-${randomBytes(6).toString("hex")}`;
}
