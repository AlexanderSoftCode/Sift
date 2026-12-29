# Contributing

Sift is pre-1.0 and maintained by one person. Please open an issue before a pull request.

## Setup and checks

```sh
bun install
bun run fetch-rg       # downloads the pinned ripgrep binary into vendor/
```

Run all four before committing:

```sh
bun test
bunx tsc --noEmit
bun run lint
bun run format:check
```

On every pull request and every push to `main`, CI runs all four checks on Linux and the test suite on macOS. Both runners use the Bun version in `package.json` and run `bun test --parallel=4`. Use that command locally to reproduce a CI failure.

- Use `bun test` or `bun test <file>`, never `bun run test`. There is no `test` script, so `bun run test` runs `/usr/bin/test`, which exits 0 without running anything.
- `bun run lint` and `bun run format:check` never auto-fix. Lint fails on any warning.
- `bun run lint` runs Bun's built-in linter on `src` and `scripts`, then two scripts. `scripts/check-suppressions.ts` bans suppression comments in production code; tests may use only `// @ts-expect-error <reason>` and `// eslint-disable-next-line <rule> -- <reason>`. `scripts/check-home-paths.ts` bans real home paths; use `/home/user` in fixtures.
- `bunfig.toml` holds the lint rules, the format settings and the import boundaries between folders (tests are exempt). `no-restricted-syntax` bans double casts everywhere and weak assertions in tests. An override replaces a rule's whole setting, so the tests' `no-restricted-syntax` repeats the double-cast entry.
- `bun lint` and `bun fmt` replace ESLint and Prettier; typescript-eslint doesn't support TypeScript 7.

## Code map

- `src/cli/`: startup, config and sessions. `run.ts` wires everything together, and `tui/` is the interactive UI.
- `src/agent/`: the agent loop and its typed events. It sees only provider types and errors, and `tools/registry`.
- `src/tools/`: one file per tool, dispatched through `registry.ts`.
- `src/exec/`: runs commands as process groups.
- `src/provider/`: model API clients, streaming, retries and the model catalog.
- `src/auth/`: Sign in with ChatGPT.
- `src/trace/`: records and reads the event log.

Import boundaries between these folders are enforced in `bunfig.toml`.

## Code conventions

- **One file per tool** (`src/tools/<tool>.ts`). Order: imports, constants, error classes, Zod args schema, `defineTool(...)`, exported executor, private helpers. Executors take typed args (`z.infer`) and never parse.
- **`Workspace`** is built once at startup and passed in. `ws.resolve(input)` returns `{ abs, rel }`: `abs` for all I/O, `rel` for messages only. `resolve` allows nonexistent paths, so executors handle `ENOENT`.
- **File I/O:** `Bun.file(abs)` once per call for `.stat()` and `.bytes()`; `node:fs` only for what it lacks (`lstat`, `realpath`, `mkdir`, `readdir`). `Bun` is a global; never import it. Use `import type` for type-only imports.
- **Errors:** each tool has `<Tool>Error extends ToolError`, taking `(message, options?: ErrorOptions)`. Pass `{ cause: err }` only when wrapping a caught error; `cause` never reaches the model. Executors throw, never catch-and-return; unexpected errnos are rethrown as they are.
- **Error messages:** `<tool>: <what went wrong, naming rel> [; <what to do instead>]`. Lowercase, no trailing period. Shared code (e.g. `WorkspaceError`) has no prefix.
- **Output notes** use square brackets (`[empty file]`, `[truncated: …]`) to stand apart from content.
- **Constants** are module-level policy, not schema fields. Tool descriptions stay static, with no dates, years or paths, so the prompt prefix stays cacheable. Tool-wide behavior goes in the description and per-field facts in `.describe()`, never both.
- **Comments** only for a reason the code and tests can't show. No comments that restate what the code does.

## Invariants

These are easy to break and are pinned by tests.

**Tools**
- Never pass a model's pattern to ripgrep as `--glob`: a positive glob overrides `.gitignore`. `runRipgrep` appends `--glob=!.git` last.
- `write_file` and `edit_file` need an earlier read of the file (a partial read counts) and refuse if its size or mtime changed since.
- `bash`: never use Bun's `timeout`, `signal` or `maxBuffer`; they kill only the direct child, not the process group.

**Providers**
- Reasoning is replayed only to the model that produced it (`reasoning_content` for Chat Completions, encrypted `responsesItems` for Responses).
- With no effort chosen, the request body is byte-identical to a request without effort support.
- API keys come only from the environment variable named in config. Every configured provider's key is hidden from `bash` and redacted from output, not just the active one's.

**CLI**
- The system prompt has no variables. OS, workspace path, date and `AGENTS.md`/`CLAUDE.md` go in the first user message, as one message: some chat templates reject two user messages in a row.
- Never `process.exit` with output pending; set `process.exitCode`. Only EPIPE on stdout is ignored, and the stderr printer never throws.
- The shebang of `src/cli/main.ts` passes `--no-env-file --config=/dev/null --tsconfig-override=/dev/null`, so a folder's `.env`, `bunfig.toml` or `tsconfig.json` can't affect startup. Compiled builds need `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`.

**Tracing**
- The CLI creates the recorder and injects the `Recorder` interface into `Session`. The TUI, agent, tools, providers, auth and executors stay independent of tracing.
- Trace code consumes `agent/events`, `provider/types` and `provider/errors`. Pass redaction and warning callbacks in from the CLI.

**Interactive UI** (`src/cli/tui/`)
- Only `src/cli/session.ts` calls `runAgent` in interactive mode.
- Every frame line fits the terminal width (`fitWidth`), and tabs and control bytes are stripped (`sanitizeText`).
- `\x1b[3J` is emitted only during a full redraw.

**Tests**
- Each test owns its state, so tests that mostly wait can use `test.concurrent`. Tests that mock a global stay serial.
- Wait for a condition, not a fixed sleep, unless the delay is what's being tested.
- Share a helper once a second file needs it, and create expensive fixtures once per file.
- Never assert the order of stdout and stderr.
- Background-job tests wait on a ready file, or they flake.
- Screen tests read scrollback and screen in one `TestScreen.lines()` call.
- Use recorded fixtures and `fakeAuth`, never real keys or sign-ins.

## Pull requests

- One concern per pull request, under about 500 lines of added production code (tests and generated files excluded).
- Delete production code the change replaces instead of keeping it for old tests.
- A pull request that fixes a bug says which test or lint rule now prevents that kind of bug, not only that instance. If no check can, say why.
- Follow the pull request template, and add `Fixes #N` for each issue the PR closes.
- Write PR titles in Conventional Commit format (`type(scope): summary`, scope optional): the PR title and description become the merge commit on `main`.
- Pull requests are merged with a merge commit, not squashed or rebased.
