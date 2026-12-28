import { describe, expect, it } from "vitest";
import { ParseError } from "../errors/index.ts";
import { parseQueryParams } from "./params.ts";

const parse = (raw: Record<string, unknown>, limitMax = 1000) =>
  parseQueryParams(raw, { limitMax });

function errorOf(raw: Record<string, unknown>): ParseError {
  try {
    parse(raw);
  } catch (error) {
    if (error instanceof ParseError) return error;
    throw error;
  }
  throw new Error("エラーになりませんでした");
}

describe("parseQueryParams", () => {
  it("省略時は既定値になる", () => {
    expect(parse({})).toEqual({
      where: {},
      order: [],
      limit: 100,
      skip: 0,
      count: false,
      keys: undefined,
      excludeKeys: undefined,
      include: [],
    });
  });

  it("GET の文字列と JSON の本文を同じ結果にする", () => {
    const expected = {
      where: { title: "a" },
      limit: 5,
      skip: 10,
      count: true,
    };
    expect(
      parse({ where: '{"title":"a"}', limit: "5", skip: "10", count: "1" }),
    ).toMatchObject(expected);
    expect(
      parse({ where: { title: "a" }, limit: 5, skip: 10, count: 1 }),
    ).toMatchObject(expected);
  });

  it("limit を上限に切り詰める", () => {
    expect(parse({ limit: "1000" }).limit).toBe(1000);
    expect(parse({ limit: "1001" }).limit).toBe(1000);
    expect(parse({}, 20).limit).toBe(20);
  });

  it("limit=0 は count と一緒のときだけ受け付ける", () => {
    expect(parse({ limit: "0", count: "1" })).toMatchObject({
      limit: 0,
      count: true,
    });
    expect(errorOf({ limit: "0" }).code).toBe(102);
    expect(errorOf({ limit: 0, count: 0 }).code).toBe(102);
  });

  it.each([
    [1, true],
    ["1", true],
    [true, true],
    ["true", true],
    [0, false],
    ["0", false],
    [false, false],
    ["false", false],
  ])("count=%j を %j とみなす", (count, expected) => {
    expect(parse({ count }).count).toBe(expected);
  });

  it("order を解釈する", () => {
    expect(parse({ order: "-score, createdAt,meta.level" }).order).toEqual([
      { field: { name: "score", path: ["score"] }, descending: true },
      { field: { name: "createdAt", column: "createdAt" }, descending: false },
      {
        field: { name: "meta.level", path: ["meta", "level"] },
        descending: false,
      },
    ]);
    expect(parse({ order: "" }).order).toEqual([]);
  });

  it.each([
    "_password_hash",
    "-_public_read",
    "$score",
    "-$score",
    "a,,b",
    "-",
    "a..b",
    'a"b',
    Array.from({ length: 11 }, (_, i) => `f${String(i)}`).join(","),
  ])("order=%s を拒否する", (order) => {
    expect(errorOf({ order }).code).toBe(102);
  });

  it("名前の一覧を配列にする", () => {
    expect(
      parse({
        keys: "title, author.name",
        excludeKeys: "body",
        include: "author,,comments.user",
      }),
    ).toMatchObject({
      keys: ["title", "author.name"],
      excludeKeys: ["body"],
      include: ["author", "comments.user"],
    });
    expect(parse({ keys: "", include: "" })).toMatchObject({
      keys: undefined,
      include: [],
    });
  });

  it.each([
    ["limit", "-1"],
    ["limit", "1.5"],
    ["limit", ""],
    ["limit", "secret"],
    ["limit", null],
    ["limit", -1],
    ["skip", "-1"],
    ["skip", 1.5],
    ["skip", "99999999999999999999"],
    ["count", "2"],
    ["count", ""],
    ["where", "{secret"],
    ["where", ""],
    ["order", 1],
    ["keys", ["title"]],
    ["excludeKeys", 1],
    ["include", {}],
  ])("%s=%j は 102 になり、値をメッセージに含めない", (name, value) => {
    const error = errorOf({ [name]: value });
    expect(error.code).toBe(102);
    expect(error.message).toBe(`Invalid value for query parameter: ${name}`);
  });

  it("distinct は未対応", () => {
    expect(errorOf({ distinct: "title" }).code).toBe(102);
  });

  it("知らないパラメータは無視する", () => {
    expect(parse({ hint: "x" })).toEqual(parse({}));
  });
});
