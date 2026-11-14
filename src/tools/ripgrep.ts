import { existsSync } from "node:fs";
import path from "node:path";

export class RipgrepNotFoundError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RipgrepNotFoundError";
  }
}

export function resolveRipgrep(
  repoRoot = path.join(import.meta.dir, "..", ".."),
  execPath = process.execPath,
): string {
  const isSourceCheckout = existsSync(path.join(repoRoot, "scripts", "fetch-rg.ts"));

  const candidate = isSourceCheckout
    ? path.join(repoRoot, "vendor", `${process.platform}-${process.arch}`, "rg")
    : path.join(path.dirname(execPath), "rg");

  if (existsSync(candidate)) return candidate;

  const hint = isSourceCheckout
    ? "run `bun run scripts/fetch-rg.ts`"
    : "reinstall @atwarp/sift";
  throw new RipgrepNotFoundError(`ripgrep (rg) not found; ${hint}`);
}
