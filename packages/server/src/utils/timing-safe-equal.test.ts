import { describe, expect, it } from "vitest";
import { timingSafeEqual } from "./timing-safe-equal.ts";

describe("timingSafeEqual", () => {
  it.each([
    ["abc", "abc", true],
    ["日本語", "日本語", true],
    ["", "", true],
    ["abc", "abd", false],
    ["abc", "abcd", false],
    ["abc", "ABC", false],
    ["abc", "", false],
  ])("%o と %o の比較は %o", async (a, b, expected) => {
    expect(await timingSafeEqual(a, b)).toBe(expected);
  });
});
