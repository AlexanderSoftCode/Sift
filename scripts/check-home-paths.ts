import { join } from "node:path";

/**
 * Deterministic check preventing real host home-directory paths from leaking
 * into committed source or test files.
 *
 * Flags `/home/<name>`, `/Users/<name>`, and `<drive>:\Users\<name>` (including
 * escaped backslashes, forward slashes, and `file://` URLs) unless `<name>` is
 * an explicit placeholder in `ALLOWED_PLACEHOLDERS`.
 */

const ALLOWED_PLACEHOLDERS = new Set(["user", "u"]);

const HOME_PATH_RE =
  /(?:(?:^|[\s"'`(=[{:,]|file:\/\/\/)([A-Za-z]:(?:\\\\|\\|\/)[Uu]sers(?:\\\\|\\|\/))|(?:^|[\s"'`(=[{:,]|file:\/\/)(\/(?:home|Users)\/))([A-Za-z0-9._-]+)/g;

export interface HomePathViolation {
  readonly file: string;
  readonly line: number;
  readonly match: string;
  readonly text: string;
}

export function findHomePathViolations(file: string, content: string): HomePathViolation[] {
  const violations: HomePathViolation[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    for (const hit of line.matchAll(HOME_PATH_RE)) {
      const prefix = hit[1] ?? hit[2] ?? "";
      const username = hit[3] ?? "";
      if (ALLOWED_PLACEHOLDERS.has(username.toLowerCase())) continue;
      violations.push({
        file,
        line: i + 1,
        match: `${prefix}${username}`,
        text: line.trim(),
      });
    }
  }

  return violations;
}

export async function scanHomePaths(root = "."): Promise<HomePathViolation[]> {
  const violations: HomePathViolation[] = [];
  const glob = new Bun.Glob("{src,scripts}/**/*.ts");
  const files: string[] = [];

  for await (const file of glob.scan(root)) {
    files.push(file.replaceAll("\\", "/"));
  }
  files.sort();

  for (const file of files) {
    const content = await Bun.file(join(root, file)).text();
    violations.push(...findHomePathViolations(file, content));
  }

  return violations;
}

if (import.meta.main) {
  const violations = await scanHomePaths(".");
  if (violations.length > 0) {
    for (const v of violations) {
      process.stderr.write(`${v.file}:${v.line}: host home path [${v.match}]: ${v.text}\n`);
    }
    process.stderr.write(
      `\nFound ${violations.length} host home path(s). Use a placeholder home directory (/home/user, /home/u, /Users/user, or C:\\Users\\user) instead.\n`,
    );
    process.exitCode = 1;
  }
}
