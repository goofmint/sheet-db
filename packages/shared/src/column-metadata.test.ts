import { describe, expect, expectTypeOf, it } from "vitest";
import {
  COLUMN_METADATA_KEYS,
  COLUMN_TYPES,
  isColumnType,
  type ColumnMetadata,
  type ColumnMetadataKey,
} from "./index.ts";

describe("カラムメタデータの定数", () => {
  it("設計 §2.1.1 の型と一致する", () => {
    expect(COLUMN_TYPES).toEqual([
      "string",
      "number",
      "boolean",
      "date",
      "array",
      "object",
      "pointer",
      "file",
      "geopoint",
    ]);
  });

  it("設計 §2.1.1 のキーと一致し、ColumnMetadata のキーとも揃っている", () => {
    expect(COLUMN_METADATA_KEYS).toEqual([
      "type",
      "required",
      "unique",
      "default",
      "min",
      "max",
      "format",
    ]);
    expectTypeOf<keyof ColumnMetadata>().toEqualTypeOf<ColumnMetadataKey>();
  });
});

describe("isColumnType", () => {
  it.each(COLUMN_TYPES)("%s をカラム型と判定する", (type) => {
    expect(isColumnType(type)).toBe(true);
  });

  it.each(["String", "relation", ""])("%j をカラム型と判定しない", (type) => {
    expect(isColumnType(type)).toBe(false);
  });
});
