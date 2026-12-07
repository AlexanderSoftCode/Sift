#!/usr/bin/env bun
import { runCli } from "./run";

process.exitCode = await runCli({
  argv: process.argv.slice(2),
  env: process.env,
  cwd: process.cwd(),
  stdout: process.stdout,
  stderr: process.stderr,
  stdinIsTTY: process.stdin.isTTY === true,
  signals: process,
  exit: (code) => process.exit(code),
});
