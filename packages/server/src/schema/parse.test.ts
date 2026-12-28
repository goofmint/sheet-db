import { ACL_COLUMNS, RESERVED_COLUMNS } from "@sheetdb/shared";
import { describe, expect, it } from "vitest";
import {
  MetadataError,
  parseColumnMetadata,
  parseSheetMetadata,
  RESERVED_COLUMN_METADATA,
} from "./index.ts";

describe("parseColumnMetadata", () => {
  it.each([undefined, "", "  "])("空セル %j は制約なし", (cell) => {
    expect(parseColumnMetadata(cell)).toEqual({});
  });

  it.each([
    {},
    { type: "string", required: true, unique: true, format: "^[a-z0-9_]+$" },
    { type: "number", min: 0, max: 100, default: 0 },
    { type: "array", default: [] },
    { default: null },
    { min: 1, max: 1 },
  ])("定義 %j をそのまま返す", (definition) => {
    expect(parseColumnMetadata(JSON.stringify(definition))).toEqual(definition);
  });

  it.each([
    ["不正な JSON", "{type: string}", "Invalid JSON"],
    ["オブジェクト以外", "[]", "expected object"],
    ["null", "null", "expected object"],
    ["未知のキー", '{"requird":true}', "requird"],
    ["未知の型", '{"type":"text"}', "type: "],
    ["required の型", '{"required":"true"}', "required: "],
    ["unique の型", '{"unique":1}', "unique: "],
    ["min の型", '{"min":"0"}', "min: "],
    ["有限でない max", '{"max":1e999}', "max: "],
    ["format の型", '{"format":1}', "format: "],
    ["不正な正規表現", '{"format":"("}', "format: Invalid regular expression"],
    ["min > max", '{"min":2,"max":1}', "min must not be greater than max"],
  ])("%s は MetadataError", (_name, cell, reason) => {
    let error: unknown;
    try {
      parseColumnMetadata(cell);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(MetadataError);
    expect(error).toMatchObject({ code: 142, column: undefined });
    expect((error as MetadataError).message).toContain(reason);
  });
});

describe("parseSheetMetadata", () => {
  it("カラム名ごとに解析し、短いメタデータ行と空の列名を許す", () => {
    expect(
      parseSheetMetadata(
        ["name", "", "constructor", "age"],
        ['{"type":"string"}', "invalid"],
      ),
    ).toEqual({ name: { type: "string" }, constructor: {}, age: {} });
  });

  it("予約カラムはセルの内容によらず固定メタデータを使う", () => {
    expect(
      parseSheetMetadata(
        ["objectId", "_public_read"],
        ["invalid", '{"type":"string"}'],
      ),
    ).toEqual({
      objectId: { type: "string", required: true, unique: true },
      _public_read: { type: "boolean", default: false },
    });
  });

  it("エラーにカラム名を付ける", () => {
    expect(() => parseSheetMetadata(["a", "b"], ["", "{"])).toThrow(
      expect.objectContaining({
        column: "b",
        reason: "Invalid JSON",
        message: 'Invalid metadata for column "b": Invalid JSON',
      }),
    );
  });
});

describe("RESERVED_COLUMN_METADATA", () => {
  it("すべての予約カラムを定義し、ACL は主体ごとの型と既定値を持つ", () => {
    expect(Object.keys(RESERVED_COLUMN_METADATA)).toEqual([
      ...RESERVED_COLUMNS,
    ]);
    for (const column of ACL_COLUMNS) {
      expect(RESERVED_COLUMN_METADATA[column]).toEqual(
        column.startsWith("_public_")
          ? { type: "boolean", default: false }
          : { type: "array", default: [] },
      );
    }
  });
});
