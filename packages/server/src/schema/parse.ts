import {
  COLUMN_TYPES,
  type ColumnMetadata,
  type ColumnMetadataKey,
} from "@sheetdb/shared";
import { z } from "zod";
import { MetadataError } from "./errors.ts";
import { RESERVED_COLUMN_METADATA } from "./reserved.ts";

function isValidPattern(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

const columnMetadataSchema = z
  .strictObject({
    type: z.enum(COLUMN_TYPES).exactOptional(),
    required: z.boolean().exactOptional(),
    unique: z.boolean().exactOptional(),
    default: z.unknown().exactOptional(),
    min: z.number().exactOptional(),
    max: z.number().exactOptional(),
    format: z
      .string()
      .refine(isValidPattern, "Invalid regular expression")
      .exactOptional(),
  } satisfies Record<ColumnMetadataKey, z.ZodType>)
  .refine(
    ({ min, max }) => min === undefined || max === undefined || min <= max,
    "min must not be greater than max",
  );

/**
 * 2 行目の 1 セルを解析する。空セル（空白のみを含む）は制約なしの `{}`。
 * JSON や定義が不正なら `MetadataError` を投げる。
 */
export function parseColumnMetadata(cell: string | undefined): ColumnMetadata {
  if (cell === undefined || cell.trim() === "") return {};

  let json: unknown;
  try {
    json = JSON.parse(cell);
  } catch {
    throw new MetadataError("Invalid JSON");
  }

  const result = columnMetadataSchema.safeParse(json);
  if (!result.success) {
    throw new MetadataError(
      result.error.issues
        .map(({ path, message }) =>
          path.length > 0 ? `${path.join(".")}: ${message}` : message,
        )
        .join("; "),
    );
  }
  return result.data;
}

/**
 * ヘッダー行とメタデータ行から、カラム名ごとのメタデータを作る。
 * 名前が空の列は無視し、予約カラムはセルの内容によらず固定メタデータを使う。
 */
export function parseSheetMetadata(
  headers: string[],
  metaRow: (string | undefined)[],
): Record<string, ColumnMetadata> {
  const reserved = new Map<string, ColumnMetadata>(
    Object.entries(RESERVED_COLUMN_METADATA),
  );
  const entries: [string, ColumnMetadata][] = [];
  for (const [index, column] of headers.entries()) {
    if (column === "") continue;
    try {
      entries.push([
        column,
        reserved.get(column) ?? parseColumnMetadata(metaRow[index]),
      ]);
    } catch (error) {
      if (error instanceof MetadataError) {
        throw new MetadataError(error.reason, column);
      }
      throw error;
    }
  }
  return Object.fromEntries(entries);
}
