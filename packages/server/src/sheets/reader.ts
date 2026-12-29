import type { ColumnMetadata } from "@sheetdb/shared";
import { isValidObjectId } from "../parse/index.ts";
import { MetadataError, parseSheetMetadata } from "../schema/index.ts";
import { quoteSheetName } from "./a1.ts";
import type { SheetsClient } from "./client.ts";
import {
  type CellValue,
  decodeCell,
  decodeRow,
  type ParseValue,
  type ValueCodecError,
} from "./values.ts";

/** 1 行目がカラム名、2 行目がメタデータ（設計 §2.1）。 */
const HEADER_ROWS = 2;

export interface SheetHeader {
  sheetName: string;
  /** 添字がシートの列番号（0 始まり）に対応する。名前が空の列は空文字のまま残す。 */
  columns: string[];
  metadata: Record<string, ColumnMetadata>;
}

export interface SheetRow {
  /** シート上の行番号（1 始まり）。データは 3 行目から。 */
  rowNumber: number;
  objectId: string;
  /** ACL カラムを含む、値のあるカラムだけを持つ。 */
  values: Record<string, ParseValue>;
  /** 変換できず `values` から除いたセル。 */
  errors: ValueCodecError[];
}

export type SkippedRowReason =
  "missing_object_id" | "invalid_object_id" | "duplicate_object_id";

/** 値はあるが、オブジェクトとして識別できない行。 */
export interface SkippedRow {
  rowNumber: number;
  reason: SkippedRowReason;
}

export interface SheetSnapshot extends SheetHeader {
  rows: SheetRow[];
  skipped: SkippedRow[];
  /** 途中の空欄行と除外した行を含む最終行番号。データが無ければ 2。 */
  rowCount: number;
}

/**
 * カラム名とメタデータだけを読む。
 * カラム名の重複やメタデータの不備は MetadataError、取得の失敗はクライアントのエラーのまま投げる。
 */
export async function readHeader(
  client: Pick<SheetsClient, "getValues">,
  sheetName: string,
): Promise<SheetHeader> {
  return parseHeader(sheetName, await client.getValues(headerRange(sheetName)));
}

/**
 * 複数のシートのカラム名とメタデータを、まとめて読む。結果は `sheetNames` の順。
 * 1 シートでも不備があれば全体を失敗とし、MetadataError の理由にシート名を含める。
 */
export async function readHeaders(
  client: Pick<SheetsClient, "batchGetValues">,
  sheetNames: string[],
): Promise<SheetHeader[]> {
  const grids = await client.batchGetValues(sheetNames.map(headerRange));
  return sheetNames.map((sheetName, i) => {
    try {
      return parseHeader(sheetName, grids[i] ?? []);
    } catch (error) {
      if (error instanceof MetadataError) {
        throw new MetadataError(
          `${error.reason} (sheet "${sheetName}")`,
          error.column,
        );
      }
      throw error;
    }
  });
}

const headerRange = (sheetName: string) =>
  `${quoteSheetName(sheetName)}!1:${HEADER_ROWS}`;

/**
 * シート全体を 1 リクエストで読む。空欄行（削除済み）は除き、識別できない行は `skipped` に分ける。
 * 投げるエラーは `readHeader` と同じ。
 */
export async function readSheet(
  client: Pick<SheetsClient, "getSheetValues">,
  sheetName: string,
): Promise<SheetSnapshot> {
  const grid = await client.getSheetValues(sheetName);
  const header = parseHeader(sheetName, grid);
  const rows: SheetRow[] = [];
  const skipped: SkippedRow[] = [];
  const seen = new Set<string>();

  for (const [index, cells] of grid.entries()) {
    if (index < HEADER_ROWS || cells.every((cell) => cell === "")) continue;
    const rowNumber = index + 1;
    const { values, errors } = decodeRow(
      cells,
      header.columns,
      header.metadata,
    );
    const { objectId } = values;
    if (objectId === undefined) {
      skipped.push({ rowNumber, reason: "missing_object_id" });
    } else if (typeof objectId !== "string" || !isValidObjectId(objectId)) {
      skipped.push({ rowNumber, reason: "invalid_object_id" });
    } else if (seen.has(objectId)) {
      skipped.push({ rowNumber, reason: "duplicate_object_id" });
    } else {
      seen.add(objectId);
      rows.push({ rowNumber, objectId, values, errors });
    }
  }

  return {
    ...header,
    rows,
    skipped,
    rowCount: Math.max(grid.length, HEADER_ROWS),
  };
}

function parseHeader(sheetName: string, grid: CellValue[][]): SheetHeader {
  const [headerCells = [], metadataCells = []] = grid;
  const columns = headerCells.map((cell) => (cellText(cell) ?? "").trim());
  const seen = new Set<string>();
  for (const column of columns) {
    if (column === "") continue;
    if (seen.has(column)) {
      throw new MetadataError("Duplicate column name", column);
    }
    seen.add(column);
  }
  return {
    sheetName,
    columns,
    metadata: parseSheetMetadata(columns, metadataCells.map(cellText)),
  };
}

/** 手入力の数値や真偽値のセルも、文字列として読む。 */
function cellText(cell: CellValue): string | undefined {
  return decodeCell(cell, "string") as string | undefined;
}
