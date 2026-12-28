import { describe, expect, it } from "vitest";
import { toRegExp } from "./regex.ts";

describe("toRegExp", () => {
  it.each([
    ["通常のパターン", "^a.c$", undefined, "abc", "abcd"],
    ["\\Q…\\E は文字どおりに扱う", "^\\Qa.c\\E", undefined, "a.cd", "abcd"],
    ["閉じていない \\Q は末尾まで", "\\Qa+(", undefined, "xa+(", "aa("],
    // SDK は値に含まれる \E を `\E\\E\Q` に置き換える
    ["SDK が引用した \\E", "^\\Qa\\E\\\\E\\Qb\\E$", undefined, "a\\Eb", "aEb"],
    ["単独の \\E は無視する", "^a\\Eb$", undefined, "ab", "aEb"],
    ["i: 大文字小文字を区別しない", "abc", "i", "xABC", "ab"],
    ["m: 行ごとの ^ と $", "^b$", "m", "a\nb", "ab"],
    ["s: . が改行に一致する", "a.b", "s", "a\nb", "ab"],
    [
      "x: 空白とコメントを無視する",
      "^ a [ #] \\ b # comment\n $",
      "x",
      "a# b",
      "a b",
    ],
    ["x: 末尾のコメント", "^ab$ # end", "x", "ab", "ab # end"],
  ])("%s", (_, pattern, options, matching, other) => {
    const regex = toRegExp(pattern, options);
    expect(regex.test(matching)).toBe(true);
    expect(regex.test(other)).toBe(false);
  });

  it.each([
    ["(", undefined],
    ["a", "g"],
    ["a", "iq"],
  ])("%s / %s は SyntaxError", (pattern, options) => {
    expect(() => toRegExp(pattern, options)).toThrow(SyntaxError);
  });
});
