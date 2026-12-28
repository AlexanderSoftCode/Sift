import { describe, expect, test } from "bun:test";
import { HELP, parseCliArgs, UsageError } from "./args";

describe("parseCliArgs", () => {
  test("-p alone gives a run with the context file on", () => {
    expect(parseCliArgs(["-p", "fix it"])).toEqual({
      kind: "run",
      prompt: "fix it",
      noContextFile: false,
    });
  });

  test("long forms and every option", () => {
    expect(
      parseCliArgs([
        "--prompt",
        "task",
        "--model",
        "m2",
        "--config",
        "/c.json",
        "--no-context-file",
        "--date",
        "2026-02-28",
      ]),
    ).toEqual({
      kind: "run",
      prompt: "task",
      model: "m2",
      config: "/c.json",
      noContextFile: true,
      date: "2026-02-28",
    });
  });

  test("-m is --model", () => {
    expect(parseCliArgs(["-p", "t", "-m", "x"])).toMatchObject({ model: "x" });
  });

  test("-h and --help win over everything else", () => {
    expect(parseCliArgs(["-h"])).toEqual({ kind: "help" });
    expect(parseCliArgs(["-p", "t", "--help"])).toEqual({ kind: "help" });
  });

  test("no -p means interactive and preserves common options", () => {
    expect(parseCliArgs([])).toEqual({ kind: "interactive", noContextFile: false });
    expect(parseCliArgs(["-m", "x", "--no-context-file"])).toEqual({
      kind: "interactive",
      model: "x",
      noContextFile: true,
    });
  });

  test.each([
    [["-p", ""], "the prompt given to -p is empty"],
    [["-p", "  \n"], "the prompt given to -p is empty"],
    [["-p", "t", "-m", " "], "--model is empty"],
    [["-m", " "], "--model is empty"],
    [["-p", "t", "--config", ""], "--config is empty"],
  ])("%j is a usage error", (argv, message) => {
    expect(() => parseCliArgs(argv)).toThrow(new UsageError(message));
  });

  test("a positional argument, an unknown flag and a missing value are usage errors", () => {
    for (const argv of [["-p", "t", "extra"], ["fix it"], ["-p", "t", "--yolo"], ["-p"]]) {
      expect(() => parseCliArgs(argv)).toThrow(UsageError);
    }
  });

  test.each(["2026-2-28", "2026-02-30", "2026-13-01", "26-02-28", "today", "2026-02-28T00:00"])(
    "--date %s is rejected",
    (date) => {
      expect(() => parseCliArgs(["-p", "t", "--date", date])).toThrow(
        `--date must be a calendar date as YYYY-MM-DD, got ${date}`,
      );
    },
  );

  test("--date accepts a leap day", () => {
    expect(parseCliArgs(["-p", "t", "--date", "2028-02-29"])).toMatchObject({
      date: "2028-02-29",
    });
  });

  test("the help lists every flag and exit code", () => {
    for (const text of [
      "--prompt",
      "--model",
      "--config",
      "--no-context-file",
      "--date",
      "--help",
    ]) {
      expect(HELP).toContain(text);
    }
    for (const code of [
      "0  done",
      "1  error",
      "2  usage",
      "3  turn",
      "4  output",
      "5  context",
      "6  task",
      "7  run token",
      "130, 143, 129",
    ]) {
      expect(HELP).toContain(code);
    }
  });
});
