import type { ColumnType } from "@sheetdb/shared";
import { describe, expect, it } from "vitest";
import {
  type CellValue,
  decodeCell,
  decodeRow,
  encodeCell,
  encodeRow,
  inferColumnType,
  ValueCodecError,
} from "./values.ts";

const iso = "2026-12-28T01:23:45.678Z";
const date = { __type: "Date", iso };
const pointer = {
  __type: "Pointer",
  className: "Post",
  objectId: "a1B2c3D4e5",
};
const file = {
  __type: "File",
  name: "abc.png",
  url: "https://files.example.com/abc.png",
};
const geopoint = { __type: "GeoPoint", latitude: 35.68, longitude: 139.76 };

const samples: [ColumnType, unknown, CellValue][] = [
  ["string", "こんにちは", "こんにちは"],
  ["number", 0, 0],
  ["number", -1.5, -1.5],
  ["boolean", true, true],
  ["boolean", false, false],
  ["date", date, iso],
  ["pointer", pointer, JSON.stringify(pointer)],
  ["file", file, JSON.stringify(file)],
  ["geopoint", geopoint, JSON.stringify(geopoint)],
  ["array", [1, "a", null, pointer], JSON.stringify([1, "a", null, pointer])],
  ["array", [], "[]"],
  ["object", { a: { b: [date] } }, JSON.stringify({ a: { b: [date] } })],
  ["object", {}, "{}"],
];

describe("往復変換", () => {
  it.each(samples)("%s: %j", (type, value, cell) => {
    expect(inferColumnType(value)).toBe(type);
    expect(encodeCell(value)).toBe(cell);
    expect(encodeCell(value, type)).toBe(cell);
    expect(decodeCell(cell, type)).toEqual(value);
    expect(decodeCell(cell)).toEqual(value);
  });

  it.each(["123", "007", "TRUE", "1e3", iso, '{"a":1}', "[1]", " x ", "=1+1"])(
    "type が string なら %j は文字列のまま",
    (text) => {
      expect(encodeCell(text, "string")).toBe(text);
      expect(decodeCell(text, "string")).toBe(text);
    },
  );
});

describe("encodeCell", () => {
  it.each([null, undefined])("%s は空セルにする", (value) => {
    expect(encodeCell(value)).toBe("");
    expect(encodeCell(value, "number")).toBe("");
    expect(inferColumnType(value)).toBeUndefined();
  });

  it("日時を UTC に正規化する", () => {
    expect(
      encodeCell({ __type: "Date", iso: "2026-12-28T09:00:00+09:00" }),
    ).toBe("2026-12-28T00:00:00.000Z");
  });

  it("Pointer の余分な項目は保存しない", () => {
    expect(encodeCell({ ...pointer, extra: 1 })).toBe(JSON.stringify(pointer));
  });

  it("入れ子の値も最上位と同じ規則で整え、null は残す", () => {
    const nested = {
      list: [null, { ...pointer, extra: 1 }],
      at: { __type: "Date", iso: "2026-12-28T09:00:00+09:00" },
      none: null,
    };
    const expected = {
      list: [null, pointer],
      at: { __type: "Date", iso: "2026-12-28T00:00:00.000Z" },
      none: null,
    };
    expect(encodeCell(nested)).toBe(JSON.stringify(expected));
    expect(decodeCell(JSON.stringify(nested), "object")).toEqual(expected);
  });

  it("url の無い File を受け付ける", () => {
    expect(encodeCell({ __type: "File", name: "a.png" }, "file")).toBe(
      '{"__type":"File","name":"a.png"}',
    );
  });

  it("未知の __type は通常のオブジェクトとして扱う", () => {
    const value = { __type: "Bytes", base64: "AA==" };
    expect(inferColumnType(value)).toBe("object");
    expect(decodeCell(encodeCell(value))).toEqual(value);
  });

  it.each([
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["bigint", 1n],
    ["JavaScript の Date", new Date(0)],
    ["iso の無い Date", { __type: "Date" }],
    ["実在しない日付", { __type: "Date", iso: "2026-02-30T00:00:00Z" }],
    [
      "UTC にすると 4 桁の年を超える日時",
      { __type: "Date", iso: "9999-12-31T23:00:00-01:00" },
    ],
    ["配列の中の範囲外の GeoPoint", [{ ...geopoint, latitude: 91 }]],
    ["オブジェクトの中の不正な Pointer", { a: { __type: "Pointer" } }],
    ["配列の中の NaN", [NaN]],
    ["objectId の無い Pointer", { __type: "Pointer", className: "Post" }],
    ["className が空の Pointer", { ...pointer, className: "" }],
    ["name の無い File", { __type: "File" }],
    ["url が文字列でない File", { ...file, url: 1 }],
    ["範囲外の緯度", { ...geopoint, latitude: 90.1 }],
    ["範囲外の経度", { ...geopoint, longitude: -180.1 }],
    ["数値でない緯度", { ...geopoint, latitude: "35" }],
  ])("%s は拒否する", (_name, value) => {
    expect(() => encodeCell(value)).toThrow(ValueCodecError);
  });

  it.each<[ColumnType, unknown]>([
    ["string", 1],
    ["number", "1"],
    ["boolean", "TRUE"],
    ["date", iso],
    ["object", []],
    ["object", pointer],
    ["pointer", file],
  ])("type が %s のとき %j は 111 にする", (type, value) => {
    expect(() => encodeCell(value, type)).toThrow(
      expect.objectContaining({ code: 111 }),
    );
  });
});

describe("decodeCell（type あり）", () => {
  it.each(["", null, undefined])("空セル %j は undefined", (cell) => {
    expect(decodeCell(cell)).toBeUndefined();
    expect(decodeCell(cell, "string")).toBeUndefined();
    expect(decodeCell(cell, "object")).toBeUndefined();
  });

  it.each<[ColumnType, CellValue, unknown]>([
    ["string", 123, "123"],
    ["string", true, "TRUE"],
    ["string", false, "FALSE"],
    ["number", "42", 42],
    ["number", " -1.5 ", -1.5],
    ["number", "1e3", 1000],
    ["number", "007", 7],
    ["boolean", "true", true],
    ["boolean", "FALSE", false],
    ["date", "2026-12-28", { __type: "Date", iso: "2026-12-28T00:00:00.000Z" }],
    [
      "date",
      "2026-12-28T10:00",
      { __type: "Date", iso: "2026-12-28T10:00:00.000Z" },
    ],
  ])("%s: %j を %j に復元する", (type, cell, value) => {
    expect(decodeCell(cell, type)).toEqual(value);
  });

  it.each<[ColumnType, CellValue]>([
    ["number", "1,234"],
    ["number", "0x10"],
    ["number", "1e999"],
    ["number", " "],
    ["number", true],
    ["boolean", 1],
    ["boolean", "yes"],
    ["date", 46384],
    ["date", "2026/12/28"],
    ["date", "2026-13-01"],
    ["date", "2026-02-30"],
    ["date", "2026-12-28T25:00:00Z"],
    ["object", "[1]"],
    ["object", "secret"],
    ["object", 1],
    ["array", "{}"],
    ["array", "null"],
    ["pointer", '{"className":"Post"}'],
    ["geopoint", '{"__type":"GeoPoint"}'],
  ])("%s: %j はエラーにする", (type, cell) => {
    expect(() => decodeCell(cell, type)).toThrow(ValueCodecError);
  });

  it("エラーにセルの内容を含めない", () => {
    let caught: unknown;
    try {
      decodeCell("{secret", "object");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ValueCodecError);
    expect((caught as ValueCodecError).message).not.toContain("secret");
    expect((caught as ValueCodecError).cause).toBeUndefined();
  });
});

describe("decodeCell（type なし）", () => {
  it.each([
    "123",
    "007",
    "TRUE",
    "false",
    "{broken",
    "[draft] title",
    "2026-12-28",
    "2026-12-28T10:00:00",
    "2026-02-30T00:00:00Z",
    '{"__type":"Pointer"}',
  ])("%j は文字列のまま返す", (text) => {
    expect(decodeCell(text)).toBe(text);
  });

  it("タイムゾーン付きの日時は Date にする", () => {
    expect(decodeCell("2026-12-28T09:00:00+09:00")).toEqual({
      __type: "Date",
      iso: "2026-12-28T00:00:00.000Z",
    });
  });
});

describe("encodeRow", () => {
  it("カラムの並びに合わせ、値の無いカラムは空セルにする", () => {
    expect(
      encodeRow(
        { score: 1, objectId: "a1", createdAt: iso, updatedAt: date },
        ["objectId", "toString", "score", "createdAt", "updatedAt"],
        { score: { type: "number" } },
      ),
    ).toEqual(["a1", "", 1, iso, iso]);
  });

  it("型が合わなければカラム名付きのエラーにする", () => {
    expect(() =>
      encodeRow({ score: "x" }, ["score"], { score: { type: "number" } }),
    ).toThrow(expect.objectContaining({ column: "score", code: 111 }));
  });

  it("カラムに無いキーは拒否する", () => {
    expect(() => encodeRow({ extra: 1 }, ["score"])).toThrow(
      expect.objectContaining({ column: "extra" }),
    );
  });

  it("循環参照は入れ子の上限で拒否する", () => {
    const circular: unknown[] = [];
    circular.push(circular);
    expect(() => encodeRow({ list: circular }, ["list"])).toThrow(
      expect.objectContaining({ column: "list", code: 111 }),
    );
  });
});

describe("decodeRow", () => {
  it("空セル・省略された末尾・名前の無いカラムを除く", () => {
    expect(
      decodeRow(
        ["a1", "", "memo", iso],
        ["objectId", "title", "", "createdAt", "updatedAt", "toString"],
      ),
    ).toEqual({ values: { objectId: "a1", createdAt: iso }, errors: [] });
  });

  it("変換できないカラムだけを errors に分ける", () => {
    const { values, errors } = decodeRow(
      ["12", "abc", '["u1"]'],
      ["title", "score", "_users_read"],
      {
        title: { type: "string" },
        score: { type: "number" },
        _users_read: { type: "array" },
      },
    );
    expect(values).toEqual({ title: "12", _users_read: ["u1"] });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.column).toBe("score");
    expect(errors[0]?.message).toBe("score: value is not a valid number");
  });

  it("入れ子が深すぎるセルも該当カラムだけのエラーにする", () => {
    const nest = (depth: number, leaf = "") =>
      "[".repeat(depth) + leaf + "]".repeat(depth);
    const { values, errors } = decodeRow(
      ["ok", nest(101), nest(100_000)],
      ["title", "allowed", "deep"],
      { allowed: { type: "array" }, deep: { type: "array" } },
    );
    expect(Object.keys(values)).toEqual(["title", "allowed"]);
    expect(errors.map((error) => error.column)).toEqual(["deep"]);
    // 最深部の値は段数に数えない
    for (const leaf of ["", "0", "null", '"x"']) {
      expect(JSON.stringify(decodeCell(nest(101, leaf), "array"))).toBe(
        nest(101, leaf),
      );
      expect(() => decodeCell(nest(102, leaf), "array")).toThrow(
        ValueCodecError,
      );
    }
    expect(decodeCell(nest(102))).toBe(nest(102));
  });

  it("encodeRow の結果を元に戻す", () => {
    const values = {
      objectId: "a1",
      createdAt: iso,
      at: date,
      owner: pointer,
      place: geopoint,
      tags: ["x"],
      done: false,
    };
    const columns = Object.keys(values);
    expect(decodeRow(encodeRow(values, columns), columns).values).toEqual(
      values,
    );
  });
});
