import { describe, expect, it } from "vitest";
import {
  cellRef,
  columnIndexToLetter,
  letterToColumnIndex,
  quoteSheetName,
  rangeRef,
  sheetNameOfRange,
} from "./index.ts";

describe("列番号と列名の変換", () => {
  it.each([
    [0, "A"],
    [25, "Z"],
    [26, "AA"],
    [51, "AZ"],
    [52, "BA"],
    [701, "ZZ"],
    [702, "AAA"],
    [18277, "ZZZ"],
  ])("%i と %s を相互に変換する", (index, letters) => {
    expect(columnIndexToLetter(index)).toBe(letters);
    expect(letterToColumnIndex(letters)).toBe(index);
  });

  it("小文字の列名も受け付ける", () => {
    expect(letterToColumnIndex("aa")).toBe(26);
  });

  it("不正な値を拒否する", () => {
    for (const index of [-1, 1.5, Number.NaN]) {
      expect(() => columnIndexToLetter(index)).toThrow(RangeError);
    }
    for (const letters of ["", "A1", "あ"]) {
      expect(() => letterToColumnIndex(letters)).toThrow(RangeError);
    }
  });
});

describe("セルと範囲の参照", () => {
  it.each([
    ["_Users", "_Users!B3"],
    ["Posts", "Posts!B3"],
    ["Sheet 1", "'Sheet 1'!B3"],
    ["It's", "'It''s'!B3"],
    ["A1", "'A1'!B3"],
    ["R1C1", "'R1C1'!B3"],
    ["2026", "'2026'!B3"],
    ["シート", "'シート'!B3"],
  ])("シート名 %s を必要なときだけ囲む", (sheetName, expected) => {
    expect(cellRef(sheetName, 1, 3)).toBe(expected);
  });

  it("両端を含む範囲を返す", () => {
    expect(rangeRef("_Users", 0, 3, 26, 5)).toBe("_Users!A3:AA5");
    expect(rangeRef("It's", 0, 1, 1, 2)).toBe("'It''s'!A1:B2");
  });

  it("行番号は 1 以上の整数に限る", () => {
    expect(() => cellRef("Posts", 0, 0)).toThrow(RangeError);
    expect(() => rangeRef("Posts", 0, 1, 0, 1.5)).toThrow(RangeError);
  });

  it("quoteSheetName は常に囲む", () => {
    expect(quoteSheetName("_Users")).toBe("'_Users'");
  });

  it.each([
    ["Posts!A1:Z1000", "Posts"],
    ["'Posts_1'!A1:Z1000", "Posts_1"],
    ["'It''s!'!A1", "It's!"],
    ["'Posts'", "Posts"],
    ["A1:B2", undefined],
  ])("sheetNameOfRange は %s からシート名を取り出す", (range, expected) => {
    expect(sheetNameOfRange(range)).toBe(expected);
  });
});
