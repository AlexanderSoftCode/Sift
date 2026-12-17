/**
 * Deterministic check preventing lint/type-checker suppression escape hatches.
 *
 * Why this exists alongside Biome:
 * Biome cannot ban its own ignore directives, and its `noTsIgnore` rule only
 * flags ignore comments (not expect-error or nocheck directives).
 *
 * Policy:
 * - Production code (`src/**`, excluding `*.test.ts`):
 *   Zero suppression directives allowed (biome ignore, ts ignore/expect-error/nocheck, eslint disable).
 * - Test files (`src/**\/*.test.ts`):
 *   ts ignore, ts nocheck, and eslint disable are always banned.
 *   ts expect-error and biome ignore are only allowed when followed by
 *   a non-empty reason (e.g. negative type tests).
 */

const PROD_FORBIDDEN: readonly { readonly name: string; readonly re: RegExp }[] = [
  { name: "biome-ignore", re: /\/\/\s*biome-ignore\b|\/\*\s*biome-ignore\b/ },
  { name: "@ts-ignore", re: /\/\/\s*@ts-ignore\b|\/\*\s*@ts-ignore\b/ },
  { name: "@ts-expect-error", re: /\/\/\s*@ts-expect-error\b|\/\*\s*@ts-expect-error\b/ },
  { name: "@ts-nocheck", re: /\/\/\s*@ts-nocheck\b|\/\*\s*@ts-nocheck\b/ },
  { name: "eslint-disable", re: /\/\/\s*eslint-disable\b|\/\*\s*eslint-disable\b/ },
];

const TEST_ALWAYS_FORBIDDEN: readonly { readonly name: string; readonly re: RegExp }[] = [
  { name: "@ts-ignore", re: /\/\/\s*@ts-ignore\b|\/\*\s*@ts-ignore\b/ },
  { name: "@ts-nocheck", re: /\/\/\s*@ts-nocheck\b|\/\*\s*@ts-nocheck\b/ },
  { name: "eslint-disable", re: /\/\/\s*eslint-disable\b|\/\*\s*eslint-disable\b/ },
];

// Require an explanation after expect-error directives in test files.
const BARE_TS_EXPECT_ERROR = /\/\/\s*@ts-expect-error\s*$/;

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly text: string;
}

const violations: Violation[] = [];
const glob = new Bun.Glob("src/**/*.ts");

for await (const file of glob.scan(".")) {
  const isTest = file.endsWith(".test.ts");
  const content = await Bun.file(file).text();
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const checks = isTest ? TEST_ALWAYS_FORBIDDEN : PROD_FORBIDDEN;
    for (const check of checks) {
      if (check.re.test(line)) {
        violations.push({ file, line: i + 1, rule: check.name, text: line.trim() });
      }
    }
    if (isTest && BARE_TS_EXPECT_ERROR.test(line)) {
      violations.push({
        file,
        line: i + 1,
        rule: "@ts-expect-error (missing reason)",
        text: line.trim(),
      });
    }
  }
}

if (violations.length > 0) {
  for (const v of violations) {
    process.stderr.write(`${v.file}:${v.line}: forbidden suppression [${v.rule}]: ${v.text}\n`);
  }
  process.stderr.write(
    `\nFound ${violations.length} forbidden suppression comment(s). Fix the underlying issue instead of silencing the checker.\n`,
  );
  process.exitCode = 1;
}
