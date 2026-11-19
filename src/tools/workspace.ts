import { realpathSync, statSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { ToolError } from "./errors";

export class WorkspaceError extends ToolError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkspaceError";
  }
}

export interface ResolvedPath {
  /** Real absolute path, for file I/O */
  abs: string;
  /** Path relative to the workspace root ("." for the root), for display and logs */
  rel: string;
}

export class Workspace {
  readonly root: string;

  constructor(rootPath: string) {
    if (!rootPath || rootPath.includes("\0")) {
      throw new WorkspaceError("Invalid workspace root");
    }
    const resolvedRoot = path.resolve(rootPath);
    try {
      this.root = realpathSync(resolvedRoot);
    } catch {
      throw new WorkspaceError(
        `workspace root does not exist: ${resolvedRoot}`,
      );
    }

    if (!statSync(this.root).isDirectory()) {
      throw new WorkspaceError(
        `workspace root is not a directory: ${this.root}`,
      );
    }
  }

  /**
   * Hot path: Called per request / tool invocation
   * Must be async so file I/O doesn't block the event loop
   *
   * Returns the real path for `input`, which may not exist yet (write_file),
   * both absolute and relative to the root. Throws WorkspaceError if the path, or any symlink along it,
   * leads outside the root. Dangling symlinks are rejected outright, since
   * writing through one would create a file wherever it points.
   */
  async resolve(input: string): Promise<ResolvedPath> {
    if (input.includes("\0")) {
      throw new WorkspaceError("path contains a null byte");
    }

    // Lexical check first, so paths outside the root never touch the filesystem
    const target = path.resolve(this.root, input);
    if (!this.contains(target)) {
      throw new WorkspaceError(`path escapes workspace: ${input}`);
    }

    // Walk up to the deepest existing ancestor so not-yet-created files resolve
    const missing: string[] = [];
    let current = target;
    for (;;) {
      let real: string;
      try {
        real = await realpath(current);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          throw new WorkspaceError(`cannot resolve ${input}: ${code}`);
        }
        // realpath fails on a dangling symlink, but lstat still sees the link
        const stats = await lstat(current).catch(() => null);
        if (stats?.isSymbolicLink()) {
          throw new WorkspaceError(
            `path goes through a dangling symlink: ${input}`,
          );
        }
        missing.unshift(path.basename(current));
        current = path.dirname(current);
        continue;
      }

      const full = path.join(real, ...missing);
      if (!this.contains(full)) {
        throw new WorkspaceError(
          `path escapes workspace via symlink: ${input}`,
        );
      }
      return { abs: full, rel: path.relative(this.root, full) || "." };
    }
  }

  private contains(p: string): boolean {
    // Root "/" already ends with a separator; appending another would match nothing
    const prefix = this.root.endsWith(path.sep)
      ? this.root
      : this.root + path.sep;
    return p === this.root || p.startsWith(prefix);
  }
}
