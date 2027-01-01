import {
  type ColumnMetadata,
  isReservedColumn,
  RESERVED_COLUMNS,
} from "@sheetdb/shared";
import { z } from "zod";
import {
  invalidClassName,
  invalidKeyName,
  operationForbidden,
  type ParseError,
  sheetCreationDisabled,
  validationError,
} from "../errors/index.ts";
import { RESERVED_COLUMN_METADATA } from "../schema/index.ts";
import { rangeRef } from "./a1.ts";
import type { SheetsClient } from "./client.ts";
import { SheetsApiError } from "./errors.ts";
import { readHeader, type SheetHeader } from "./reader.ts";
import { type CellValue, inferColumnType, withColumn } from "./values.ts";

/** 作成するシートの大きさ。Google スプレッドシートの新規シートに合わせる。 */
const INITIAL_ROWS = 1000;
const MIN_INITIAL_COLUMNS = 26;

/** Google スプレッドシートのシート名の上限は 100 文字。 */
const sheetNameSchema = z
  .string()
  .max(100)
  .regex(/^_?[A-Za-z][A-Za-z0-9_]*$/);
const columnNameSchema = z.string().regex(/^_?[A-Za-z][A-Za-z0-9_]*$/);

const reservedMetadata = new Map<string, ColumnMetadata>(
  Object.entries(RESERVED_COLUMN_METADATA),
);

type NewColumns = Readonly<Record<string, ColumnMetadata>>;

interface NameOptions {
  /** 既定シートの準備など内部の処理で、予約された名前を許可する。API の入力には使わない。 */
  system?: boolean;
}

export interface CreateSheetOptions extends NameOptions {
  /** 設定 `allow_create_sheet_via_api` の値。 */
  allowCreate: boolean;
}

export interface AddColumnsOptions extends NameOptions {
  /** 設定 `allow_add_column_via_api` の値。 */
  allowAdd: boolean;
}

/** シート名として使えるかを返す。`_` 始まりは `system` を指定したときだけ使える。 */
export function isValidSheetName(
  name: string,
  { system = false }: NameOptions = {},
): boolean {
  return (
    sheetNameSchema.safeParse(name).success && (system || !name.startsWith("_"))
  );
}

/** 新しく作るシートの名前を検証する。使えなければ 103。 */
export function assertSheetName(name: string, options?: NameOptions): void {
  if (!isValidSheetName(name, options)) throw invalidClassName();
}

/** 大文字小文字だけが違うシートが既にあることを表す 103。 */
export function classNameConflict(): ParseError {
  return invalidClassName(
    "A class whose name differs only in case already exists.",
  );
}

/** 新しく追加するカラムの名前を検証する。使えなければ 105。 */
export function assertColumnName(
  name: string,
  { system = false }: NameOptions = {},
): void {
  if (
    !columnNameSchema.safeParse(name).success ||
    (!system && isReservedColumn(name))
  ) {
    throw invalidKeyName(`Invalid key name: ${name}`);
  }
}

/**
 * `values` のうち `existing` に無いキーを、値から推定した `type` 付きの新しいカラムとして返す。
 * 予約カラムは除く。`null` は型を推定できないため、`type` を付けない。
 * 予約された名前など使えないキーは 105、値が不正なら ValueCodecError。
 */
export function inferColumnsFromValues(
  values: Readonly<Record<string, unknown>>,
  existing: readonly string[],
): Record<string, ColumnMetadata> {
  const known = new Set<string>([...existing, ...RESERVED_COLUMNS]);
  known.delete(""); // 名前の無い列の位置を示すもので、カラム名ではない
  const columns: Record<string, ColumnMetadata> = {};
  for (const [name, value] of Object.entries(values)) {
    if (known.has(name)) continue;
    assertColumnName(name);
    const type = withColumn(name, () => inferColumnType(value));
    columns[name] = type === undefined ? {} : { type };
  }
  return columns;
}

/**
 * 予約カラムと `extraColumns` を持つシートを作る。
 * 同名のシートが既にあれば、空の場合だけ見出しを書き、そうでなければ変更せずに見出しを返す。
 * 後者では `extraColumns` が揃っているとは限らないため、呼び出し側が `addColumns` で補う。
 */
export async function createSheet(
  client: SheetsClient,
  sheetName: string,
  extraColumns: NewColumns,
  { allowCreate, system = false }: CreateSheetOptions,
): Promise<SheetHeader> {
  assertSheetName(sheetName, { system });
  if (!allowCreate) throw sheetCreationDisabled();
  for (const name of Object.keys(extraColumns)) {
    assertColumnName(name, { system });
  }
  const names = [
    ...new Set<string>([...RESERVED_COLUMNS, ...Object.keys(extraColumns)]),
  ];
  const empty: SheetHeader = { sheetName, columns: [], metadata: {} };

  try {
    await client.addSheet(sheetName, {
      rows: INITIAL_ROWS,
      cols: Math.max(MIN_INITIAL_COLUMNS, names.length),
    });
  } catch (error) {
    // 応答だけが失われて再試行した場合も、作成済みのシートと名前が重複して失敗する
    if (
      !(error instanceof SheetsApiError) ||
      error.reason !== "invalid_request"
    ) {
      throw error;
    }
    await assertSheetExists(client, sheetName, error);
    const header = await readHeader(client, sheetName);
    if (header.columns.some((column) => column !== "")) return header;
    // 計算結果が空文字の数式も、上書きしないよう空とはみなさない
    const grid = await client.getSheetValues(sheetName, { formulas: true });
    if (grid.some((row) => row.some((cell) => cell !== ""))) {
      throw validationError("The sheet has data but no column names.");
    }
    await client.ensureGridSize(sheetName, {
      minRows: 2,
      minCols: names.length,
    });
  }
  return writeColumns(client, empty, names, extraColumns);
}

/**
 * `header` に無いカラムを、見出しとデータの右端に追加し、追加後の見出しを返す。
 * 既にあるカラムは変更しない。見出しより右にデータがあれば、その列は名前の無い列として返す。
 * `header` は、直列化された書き込みの中で `readHeader` により読み直したものを渡す。
 * 古い見出しを渡すと、その後に追加されたカラムを上書きする。
 */
export async function addColumns(
  client: SheetsClient,
  header: SheetHeader,
  newColumns: NewColumns,
  { allowAdd, system = false }: AddColumnsOptions,
): Promise<SheetHeader> {
  const known = new Set(header.columns);
  known.delete("");
  const names = Object.keys(newColumns).filter((name) => !known.has(name));
  if (names.length === 0) return header;
  for (const name of names) assertColumnName(name, { system });
  if (!allowAdd) {
    throw operationForbidden("Adding columns via API is disabled.");
  }
  const base = await skipUnnamedData(client, header);
  await client.ensureGridSize(header.sheetName, {
    minRows: 2,
    minCols: base.columns.length + names.length,
  });
  return writeColumns(client, base, names, newColumns);
}

/**
 * 見出しより右にもデータがあれば、その列を名前の無い列として見出しに含める。
 * 既存のセルが、追加したカラム（`objectId` など）の値として読まれるのを防ぐ。
 */
async function skipUnnamedData(
  client: SheetsClient,
  header: SheetHeader,
): Promise<SheetHeader> {
  // 計算結果が空文字の数式も、データのある列とみなす
  const grid = await client.getSheetValues(header.sheetName, {
    formulas: true,
  });
  const width = grid.reduce((max, row) => Math.max(max, row.length), 0);
  const unnamed = Math.max(0, width - header.columns.length);
  return {
    ...header,
    columns: [...header.columns, ...Array<string>(unnamed).fill("")],
  };
}

/**
 * 同名のシートが無ければ元のエラーを投げる。
 * シート名の重複は大文字小文字を区別せずに判定されるため、表記だけが違うシートがあれば 103。
 */
async function assertSheetExists(
  client: SheetsClient,
  sheetName: string,
  cause: SheetsApiError,
): Promise<void> {
  const titles = (await client.getSpreadsheetMeta()).sheets.map(
    ({ title }) => title,
  );
  if (titles.includes(sheetName)) return;
  const lowerName = sheetName.toLowerCase();
  if (titles.some((title) => title.toLowerCase() === lowerName)) {
    throw classNameConflict();
  }
  throw cause;
}

/** 片方の行だけが書かれないよう、カラム名とメタデータを 1 つの範囲として書く。 */
async function writeColumns(
  client: SheetsClient,
  header: SheetHeader,
  names: string[],
  definitions: NewColumns,
): Promise<SheetHeader> {
  const added = names.map((name): [string, ColumnMetadata] => [
    name,
    reservedMetadata.get(name) ?? definitions[name] ?? {},
  ]);
  const cells: CellValue[][] = [
    names,
    added.map(([, metadata]) => JSON.stringify(metadata)),
  ];
  const start = header.columns.length;
  await client.updateValues(
    rangeRef(header.sheetName, start, 1, start + names.length - 1, 2),
    cells,
  );
  return {
    sheetName: header.sheetName,
    columns: [...header.columns, ...names],
    metadata: Object.fromEntries([
      ...Object.entries(header.metadata),
      ...added,
    ]),
  };
}
