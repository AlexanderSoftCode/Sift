import { describe, expect, test } from "bun:test";
import { findSuppressions } from "./check-suppressions";

const rules = (file: string, content: string) =>
  findSuppressions(file, content).map((v) => `${v.line} ${v.rule}`);

describe("findSuppressions", () => {
  test.each([
    ["// eslint-disable-next-line no-console", "1 lint disable"],
    ["// eslint-disable-next-line no-console -- reason", "1 lint disable"],
    ["log(); // eslint-disable-line", "1 lint disable"],
    ["// oxlint-disable-next-line no-console", "1 lint disable"],
    ["/*\n eslint-disable\n*/", "2 lint disable"],
    ['/* eslint no-console: "off" */', "1 lint config comment"],
    ["\n/*\neslint no-console: 0\n*/", "2 lint config comment"],
    ["// @ts-ignore", "1 @ts-ignore"],
    ["/* @ts-nocheck */", "1 @ts-nocheck"],
    ["// @ts-expect-error reason", "1 @ts-expect-error"],
    ["/** @ts-expect-error */", "1 @ts-expect-error"],
  ])("production code: %j is banned", (content, expected) => {
    expect(rules("src/a.ts", content)).toEqual([expected]);
  });

  test("tests may use the two forms that state a reason", () => {
    const content = [
      "// @ts-expect-error not part of the type",
      "  // eslint-disable-next-line require-yield -- throws before yielding",
    ].join("\n");
    expect(rules("src/a.test.ts", content)).toEqual([]);
  });

  test("tests may not omit the reason or rule, or use any other form", () => {
    const content = [
      "// @ts-expect-error",
      "/* @ts-expect-error */",
      "// eslint-disable-next-line require-yield",
      "// eslint-disable-next-line -- reason",
      "/* eslint-disable no-console -- reason */",
      "// oxlint-disable-next-line no-console -- reason",
      "/* eslint no-console: 0 */",
      "// @ts-ignore reason",
    ].join("\n");
    expect(rules("src/a.test.ts", content)).toEqual([
      "1 @ts-expect-error",
      "2 @ts-expect-error",
      "3 lint disable",
      "4 lint disable",
      "5 lint disable",
      "6 lint disable",
      "7 lint config comment",
      "8 @ts-ignore",
    ]);
  });
});
