import type { ColumnMetadata, ColumnType } from "@sheetdb/shared";
import { describe, expect, it } from "vitest";
import { validateObject, type ValidationMode } from "./index.ts";

function codes(
  value: unknown,
  definition: ColumnMetadata,
  mode: ValidationMode = "create",
): number[] {
  const result = validateObject({ f: value }, { f: definition }, { mode });
  return result.ok ? [] : result.errors.map(({ code }) => code);
}

const pointer = { __type: "Pointer", className: "Post", objectId: "abc" };
const file = { __type: "File", name: "a.png", url: "https://example.com/a" };
const geopoint = { __type: "GeoPoint", latitude: 35.6, longitude: 139.7 };
const date = { __type: "Date", iso: "2026-12-28T00:00:00.000Z" };

describe("型", () => {
  it.each<[ColumnType, unknown]>([
    ["string", ""],
    ["number", 0],
    ["boolean", false],
    ["date", new Date(0)],
    ["date", date],
    ["array", []],
    ["object", { a: 1 }],
    ["pointer", pointer],
    ["file", file],
    ["file", { __type: "File", name: "a.png" }],
    ["geopoint", geopoint],
  ])("%s は %j を受け付ける", (type, value) => {
    expect(codes(value, { type })).toEqual([]);
  });

  it.each<[ColumnType, unknown]>([
    ["string", 1],
    ["number", "1"],
    ["number", Number.NaN],
    ["boolean", "true"],
    ["date", "2026-12-28T00:00:00.000Z"],
    ["date", new Date(Number.NaN)],
    ["date", { __type: "Date", iso: "2026-02-30T00:00:00.000Z" }],
    ["array", { 0: "a" }],
    ["object", []],
    ["object", new Date(0)],
    ["object", pointer],
    ["object", { __op: "Increment", amount: 1 }],
    ["pointer", { ...pointer, objectId: "" }],
    ["pointer", file],
    ["file", { __type: "File" }],
    ["geopoint", { ...geopoint, latitude: 91 }],
    ["geopoint", { ...geopoint, longitude: -181 }],
  ])("%s は %j を 111 で拒否する", (type, value) => {
    expect(codes(value, { type, min: 1000, format: "^$" })).toEqual([111]);
  });

  it("type が無ければ型を検証しない", () => {
    expect(codes(1, {})).toEqual([]);
    expect(codes("a", {})).toEqual([]);
  });
});

describe("min / max / format", () => {
  it.each([
    [0, []],
    [1, []],
    [2, []],
    [-1, [142]],
    [3, [142]],
    ["", []],
    ["𠮷𠮷", []],
    ["abc", [142]],
    [[1, 2], []],
    [[1, 2, 3], [142]],
    [true, []],
  ])("範囲 0〜2 で %j は %j", (value, expected) => {
    expect(codes(value, { min: 0, max: 2 })).toEqual(expected);
  });

  it.each<[ColumnMetadata, unknown, unknown]>([
    [{ type: "number", min: 0 }, 0, -1],
    [{ type: "number", max: 0 }, 0, 1],
    [{ type: "string", min: 1, max: 2 }, "ab", "abc"],
    [{ type: "string", format: "^a$" }, "a", "b"],
    [{ type: "array", min: 1 }, [1], []],
  ])("type を指定した %j は %j を通し %j を拒否する", (definition, ok, ng) => {
    expect(codes(ok, definition)).toEqual([]);
    expect(codes(ng, definition)).toEqual([142]);
  });

  it("format は書かれたとおりに照合し、暗黙のアンカーを付けない", () => {
    expect(codes("xay", { format: "a" })).toEqual([]);
    expect(codes("xay", { format: "^a$" })).toEqual([142]);
    expect(codes(1, { format: "^a$" })).toEqual([]);
  });

  it("違反をすべて返し、メッセージに値を含めない", () => {
    expect(
      validateObject(
        { a: "secret", b: 5 },
        { a: { max: 1, format: "^x" }, b: { min: 6 }, c: { required: true } },
        { mode: "create" },
      ),
    ).toEqual({
      ok: false,
      errors: [
        { column: "a", code: 142, message: "Length of a must be at most 1." },
        {
          column: "a",
          code: 142,
          message: "a does not match the required format.",
        },
        { column: "b", code: 142, message: "b must be at least 6." },
        { column: "c", code: 142, message: "c is required." },
      ],
    });
  });
});

describe("required / default", () => {
  const deletion = { __op: "Delete" };

  it.each([undefined, null, deletion])(
    "作成時の %j には既定値を適用してから required を判定する",
    (value) => {
      expect(
        validateObject(
          { f: value },
          { f: { required: true, default: 0 } },
          { mode: "create" },
        ),
      ).toEqual({ ok: true, values: { f: 0 } });
      expect(codes(value, { required: true })).toEqual([142]);
      expect(codes(value, { required: true, default: null })).toEqual([142]);
      expect(codes(value, { required: true, default: deletion })).toEqual([
        142,
      ]);
    },
  );

  it("指定された値を既定値で上書きしない", () => {
    expect(
      validateObject(
        { f: false },
        { f: { default: true } },
        { mode: "create" },
      ),
    ).toEqual({ ok: true, values: { f: false } });
  });

  it("既定値も検証する", () => {
    expect(codes(null, { type: "number", default: "0" })).toEqual([111]);
  });

  it("既定値の複製を返し、入力を変更しない", () => {
    const metadata = { tags: { default: [] } };
    const values = {};
    const result = validateObject(values, metadata, { mode: "create" });
    expect(result).toEqual({ ok: true, values: { tags: [] } });
    expect(result.ok && result.values["tags"]).not.toBe(metadata.tags.default);
    expect(values).toEqual({});
  });

  it("更新では指定の無いカラムを検証せず、既定値も適用しない", () => {
    expect(
      validateObject(
        { other: 1 },
        { f: { required: true }, g: { default: 1 } },
        { mode: "update" },
      ),
    ).toEqual({ ok: true, values: { other: 1 } });
  });

  it.each([undefined, null, deletion])(
    "更新での %j は required なら拒否し、そうでなければ既定値を適用しない",
    (value) => {
      expect(codes(value, { required: true, default: 1 }, "update")).toEqual([
        142,
      ]);
      expect(codes(value, { type: "string", default: "a" }, "update")).toEqual(
        [],
      );
    },
  );

  it("Delete 操作はメタデータの有無によらず null にする", () => {
    expect(
      validateObject(
        { f: deletion, g: deletion },
        { f: {} },
        { mode: "update" },
      ),
    ).toEqual({ ok: true, values: { f: null, g: null } });
  });
});

it("unique はここでは検証しない", () => {
  expect(codes("a", { unique: true })).toEqual([]);
});
