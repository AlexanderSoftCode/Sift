/**
 * Bans comments that silence the linter or type checker, which `bun lint` can't do itself.
 *
 * Production code (`src/**`, excluding `*.test.ts`): none allowed.
 * Test files: only `@ts-expect-error <reason>` and
 * `// eslint-disable-next-line <rule> -- <reason>`.
 */

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly text: string;
}

// `bun lint` also obeys oxlint directives and `/* eslint rule: off */` blocks, including
// blocks whose directive starts on a later line than the `/*`.
const SUPPRESSIONS: readonly {
  readonly name: string;
  readonly re: RegExp;
  readonly allowedInTests?: RegExp;
}[] = [
  { name: "@ts-ignore", re: /\/[/*]+\s*@ts-ignore\b/g },
  { name: "@ts-nocheck", re: /\/[/*]+\s*@ts-nocheck\b/g },
  {
    name: "@ts-expect-error",
    re: /\/[/*]+\s*@ts-expect-error\b/g,
    allowedInTests: /^\/\/\s*@ts-expect-error\s+\S/,
  },
  {
    name: "lint disable",
    re: /\b(?:es|ox)lint-disable\b/g,
    allowedInTests: /^\/\/ eslint-disable-next-line [\w@].* -- \S/,
  },
  { name: "lint config comment", re: /\/\*\s*eslint\s/g },
];

export function findSuppressions(file: string, content: string): Violation[] {
  const isTest = file.endsWith(".test.ts");
  const lines = content.split("\n");
  const violations: Violation[] = [];
  for (const { name, re, allowedInTests } of SUPPRESSIONS) {
    for (const match of content.matchAll(re)) {
      const line = content.slice(0, match.index).split("\n").length;
      const text = (lines[line - 1] ?? "").trim();
      if (isTest && allowedInTests?.test(text)) continue;
      violations.push({ file, line, rule: name, text });
    }
  }
  return violations.sort((a, b) => a.line - b.line);
}

if (import.meta.main) {
  const violations: Violation[] = [];
  for await (const file of new Bun.Glob("src/**/*.ts").scan(".")) {
    violations.push(...findSuppressions(file, await Bun.file(file).text()));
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
}
