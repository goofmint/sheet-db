import type { ColumnMetadata } from "@sheetdb/shared";
import {
  fromValidationIssues,
  objectNotFound,
  sheetCreationDisabled,
  validationError,
} from "../errors/index.ts";
import {
  generateObjectId,
  withCreateTimestamps,
  withUpdateTimestamp,
} from "../parse/index.ts";
import {
  RESERVED_COLUMN_METADATA,
  validateObject,
  type ValidationMode,
} from "../schema/index.ts";
import {
  addColumns,
  cellRef,
  classNameConflict,
  createSheet,
  inferColumnsFromValues,
  quoteSheetName,
  rangeRef,
  readSheet,
  type SheetHeader,
  type SheetRow,
  SheetsApiError,
  type SheetsClient,
  type SheetSnapshot,
} from "../sheets/index.ts";
import {
  type CellValue,
  decodeRow,
  encodeRow,
  type ParseValue,
} from "../sheets/values.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { assertOperationTargets, resolveOperations } from "./operations.ts";

/** グリッドの行が足りないときに、まとめて用意する行数。 */
const ROW_GROWTH = 1000;

export interface WriteOptions {
  /** 設定 `allow_add_column_via_api` の値。 */
  allowAddColumn: boolean;
  /**
   * 2 行目のメタデータに `unique` が無くても、重複を拒否するカラム。
   * 権限の判定に使う値のように、シートの編集で制約が外れると困るものに指定する。
   */
  uniqueColumns?: readonly string[];
}

export interface CreateOptions extends WriteOptions {
  /** 設定 `allow_create_sheet_via_api` の値。省略時は false で、シートが無ければ 141。 */
  allowCreateSheet?: boolean;
  /** 使用する objectId。省略時は生成する。形式は検証しない。使用済みなら 142。 */
  objectId?: string;
}

export interface UpdateOptions extends WriteOptions {
  /** 書き込む時点でこの値を持つ行だけを更新する。1 つでも違えば 101。 */
  expected?: Readonly<Record<string, string>>;
}

/** シートに反映済みの 1 行分の変更。 */
export interface RowWrite {
  operation: "create" | "update" | "delete";
  sheetName: string;
  objectId: string;
  /** シート上の行番号（1 始まり）。 */
  rowNumber: number;
  /**
   * 書き込み後の行全体（ACL カラムを含み、値の無いカラムは含まない）。
   * シートから読み直したときと同じ形式。削除では空。
   */
  values: Record<string, ParseValue>;
  /** 書き込み後の見出し。添字がシートの列番号に対応する。 */
  columns: string[];
  /** 書き込み後の最終行番号（空欄行を含む）。 */
  rowCount: number;
}

/*
 * 以下の関数は、シートの読み込みから書き込みまでの間に他の書き込みが入らないことを前提とする。
 * `SheetWriter` の直列化の中だけで呼ぶ。
 */

/**
 * 最終行の次の行にオブジェクトを書く。シートが無ければ作る。
 * 日時と、指定が無い場合の `objectId` はここで決める。
 */
export async function insertRow(
  client: SheetsClient,
  sheetName: string,
  input: Readonly<Record<string, unknown>>,
  options: CreateOptions,
): Promise<RowWrite> {
  assertOperationTargets(input);
  let snapshot = await readSheetIfExists(client, sheetName);
  // 見出しを書く前に失敗した作成の続きも、作成として扱う
  if (!snapshot || (options.allowCreateSheet && isBlank(snapshot))) {
    snapshot = await createMissingSheet(client, sheetName, input, options);
  }
  const ids = new Set(snapshot.rows.map((row) => row.objectId));
  if (options.objectId !== undefined && ids.has(options.objectId)) {
    throw validationError("objectId must be unique.");
  }
  let objectId = options.objectId ?? generateObjectId();
  while (ids.has(objectId)) objectId = generateObjectId();

  const { createdAt, updatedAt, ...fields } = withCreateTimestamps(input);
  const resolved = resolveOperations(fields, snapshot.columns);
  const values = {
    ...validate({ ...resolved, objectId }, snapshot, "create"),
    createdAt,
    updatedAt,
  };
  const plan = planWrite(snapshot, values);
  assertRequired(snapshot, values, plan);
  assertUnique(snapshot, plan, options);

  const { columns, metadata } = await extendHeader(
    client,
    snapshot,
    plan,
    options,
  );
  const rowNumber = snapshot.rowCount + 1;
  const cells = encodeRow(values, columns, metadata);
  await writeNewRow(client, sheetName, rowNumber, cells);
  return {
    operation: "create",
    sheetName,
    objectId,
    rowNumber,
    values: plan.values,
    columns,
    rowCount: rowNumber,
  };
}

/** `changes` のカラムのうち、値が変わるセルだけを書く。行が無ければ 101。 */
export async function updateRow(
  client: SheetsClient,
  sheetName: string,
  objectId: string,
  changes: Readonly<Record<string, unknown>>,
  options: UpdateOptions,
): Promise<RowWrite> {
  assertOperationTargets(changes);
  const snapshot = await readExistingSheet(client, sheetName);
  const row = findRow(snapshot, objectId);
  const matches = Object.entries(options.expected ?? {}).every(
    ([column, value]) => row.values[column] === value,
  );
  if (!matches) throw objectNotFound();
  const { updatedAt, ...fields } = withUpdateTimestamp(changes);
  const resolved = resolveOperations(fields, snapshot.columns, row);
  const values = { ...validate(resolved, snapshot, "update"), updatedAt };
  const plan = planWrite(snapshot, values);
  assertRequired(snapshot, values, plan);
  assertUnique(snapshot, plan, options, row);

  const { columns, metadata } = await extendHeader(
    client,
    snapshot,
    plan,
    options,
  );
  const before = encodeRow(row.values, columns, metadata);
  const cells = encodeRow(values, columns, metadata);
  const broken = new Set(row.errors.map(({ column }) => column));
  await client.batchUpdateValues(
    columns.flatMap((column, index) => {
      const cell = cells[index] ?? "";
      const changed =
        Object.hasOwn(values, column) &&
        (cell !== before[index] || broken.has(column));
      return changed
        ? [
            {
              range: cellRef(sheetName, index, row.rowNumber),
              values: [[cell]],
            },
          ]
        : [];
    }),
  );
  return {
    operation: "update",
    sheetName,
    objectId,
    rowNumber: row.rowNumber,
    values: Object.fromEntries([
      ...Object.entries(row.values).filter(
        ([column]) => !Object.hasOwn(values, column),
      ),
      ...Object.entries(plan.values),
    ]),
    columns,
    rowCount: snapshot.rowCount,
  };
}

/** 行番号を保つため、行を消さずに全セルを空にする。行が無ければ 101。 */
export async function clearRow(
  client: SheetsClient,
  sheetName: string,
  objectId: string,
): Promise<RowWrite> {
  const snapshot = await readExistingSheet(client, sheetName);
  const { rowNumber } = findRow(snapshot, objectId);
  // カラム名の無い列に値が残ると空欄行にならないため、列を限定しない
  await client.clearValues(
    `${quoteSheetName(sheetName)}!${rowNumber}:${rowNumber}`,
  );
  return {
    operation: "delete",
    sheetName,
    objectId,
    rowNumber,
    values: {},
    columns: snapshot.columns,
    rowCount: snapshot.rowCount,
  };
}

/**
 * シートを読む。シートが無ければ、あるシートの名前を `whenMissing` に渡した結果を返す。
 * 通常の書き込みでは、存在の確認にリクエストを使わない。
 */
async function readSheetOr<T>(
  client: SheetsClient,
  sheetName: string,
  whenMissing: (titles: string[]) => T,
): Promise<SheetSnapshot | T> {
  try {
    return await readSheet(client, sheetName);
  } catch (error) {
    // 存在しないシートの読み込みは、範囲の誤りとして拒否される
    if (
      !(error instanceof SheetsApiError) ||
      error.reason !== "invalid_request"
    ) {
      throw error;
    }
    const titles = (await client.getSpreadsheetMeta()).sheets.map(
      ({ title }) => title,
    );
    if (titles.includes(sheetName)) throw error;
    return whenMissing(titles);
  }
}

/** 作成用。シートが無ければ undefined、表記だけが違うシートがあれば 103。 */
function readSheetIfExists(
  client: SheetsClient,
  sheetName: string,
): Promise<SheetSnapshot | undefined> {
  return readSheetOr(client, sheetName, (titles) => {
    const name = sheetName.toLowerCase();
    if (titles.some((title) => title.toLowerCase() === name)) {
      throw classNameConflict();
    }
    return undefined;
  });
}

/** 更新と削除用。キャッシュにだけ残っているシートなら、行が無いときと同じ 101。 */
function readExistingSheet(
  client: SheetsClient,
  sheetName: string,
): Promise<SheetSnapshot> {
  return readSheetOr(client, sheetName, () => {
    throw objectNotFound();
  });
}

/** 見出しもデータも無いシートか。`rowCount` は見出しの 2 行を含む。 */
function isBlank({ columns, rowCount }: SheetSnapshot): boolean {
  return rowCount <= 2 && columns.every((column) => column === "");
}

/** `input` のフィールドをカラムに持つシートを作る。書けない値なら、作らずにエラーにする。 */
async function createMissingSheet(
  client: SheetsClient,
  sheetName: string,
  input: Readonly<Record<string, unknown>>,
  { allowCreateSheet = false }: CreateOptions,
): Promise<SheetSnapshot> {
  if (!allowCreateSheet) throw sheetCreationDisabled();
  const values = resolveOperations(withCreateTimestamps(input), []);
  const newFields = inferColumnsFromValues(values, []);
  const metadata = { ...RESERVED_COLUMN_METADATA, ...newFields };
  encodeRow(values, Object.keys(metadata), metadata);

  await createSheet(client, sheetName, newFields, { allowCreate: true });
  // 同時に手作業で作られたシートなら内容が異なりうるため、読み直す
  return readSheet(client, sheetName);
}

function findRow(snapshot: SheetSnapshot, objectId: string): SheetRow {
  const row = snapshot.rows.find(
    (candidate) => candidate.objectId === objectId,
  );
  if (!row) throw objectNotFound();
  return row;
}

function validate(
  values: Record<string, unknown>,
  { metadata }: SheetHeader,
  mode: ValidationMode,
): Record<string, unknown> {
  const result = validateObject(values, metadata, { mode });
  if (!result.ok) throw fromValidationIssues(result.errors);
  return result.values;
}

interface WritePlan {
  /** 追加するカラム。フィールド、予約カラムの順に右端へ並ぶ。 */
  newFields: Record<string, ColumnMetadata>;
  newReserved: Record<string, ColumnMetadata>;
  /** 書き込む値を、シートから読み直したときの形式にしたもの。 */
  values: Record<string, ParseValue>;
}

/** 不正な値で見出しだけが書き換わらないよう、何も書く前に行全体を変換する。 */
function planWrite(
  { columns, metadata }: SheetHeader,
  values: Record<string, unknown>,
): WritePlan {
  const newFields = inferColumnsFromValues(values, columns);
  // 手作業で作られたシートには、予約カラムが無いことがある
  const newReserved = Object.fromEntries(
    Object.entries<ColumnMetadata>(RESERVED_COLUMN_METADATA).filter(
      ([name]) => Object.hasOwn(values, name) && !columns.includes(name),
    ),
  );
  const added = { ...newFields, ...newReserved };
  // 実際の追加位置は `addColumns` が決める。値の検証と変換の結果は、列の位置に左右されない
  const allColumns = [...columns, ...Object.keys(added)];
  const allMetadata = { ...metadata, ...added };
  const cells = encodeRow(values, allColumns, allMetadata);
  return {
    newFields,
    newReserved,
    values: decodeRow(cells, allColumns, allMetadata).values,
  };
}

/** 空文字のように、空セルになって失われる値で `required` のカラムが空になるなら 142。 */
function assertRequired(
  { metadata }: SheetHeader,
  input: Record<string, unknown>,
  { values }: WritePlan,
): void {
  for (const [column, { required }] of Object.entries(metadata)) {
    if (
      required &&
      Object.hasOwn(input, column) &&
      !Object.hasOwn(values, column)
    ) {
      throw validationError(`${column} is required.`);
    }
  }
}

/** `unique` か `uniqueColumns` のカラムの値が、`self` 以外の行と重複していれば 142。値が無ければ重複とみなさない。 */
function assertUnique(
  { rows, metadata }: SheetSnapshot,
  { values }: WritePlan,
  { uniqueColumns = [] }: WriteOptions,
  self?: SheetRow,
): void {
  for (const [column, value] of Object.entries(values)) {
    const unique =
      uniqueColumns.includes(column) ||
      (Object.hasOwn(metadata, column) && metadata[column]?.unique);
    if (!unique) continue;
    const key = canonicalJson(value);
    const duplicated = rows.some(
      (row) =>
        row !== self &&
        Object.hasOwn(row.values, column) &&
        canonicalJson(row.values[column]) === key,
    );
    if (duplicated) throw validationError(`${column} must be unique.`);
  }
}

/** 追加位置を決める読み込みを 1 回で済ませるため、フィールドと予約カラムをまとめて追加する。 */
async function extendHeader(
  client: SheetsClient,
  header: SheetHeader,
  { newFields, newReserved }: WritePlan,
  { allowAddColumn }: WriteOptions,
): Promise<SheetHeader> {
  return addColumns(
    client,
    header,
    { ...newFields, ...newReserved },
    {
      // 予約カラムだけなら、設定にかかわらず追加する
      allowAdd: allowAddColumn || Object.keys(newFields).length === 0,
      // `newFields` の名前は `inferColumnsFromValues` で検証済み
      system: true,
    },
  );
}

/** 行を書く。グリッドの行が足りなければ、広げてから書き直す。 */
async function writeNewRow(
  client: SheetsClient,
  sheetName: string,
  rowNumber: number,
  cells: CellValue[],
): Promise<void> {
  const range = rangeRef(sheetName, 0, rowNumber, cells.length - 1, rowNumber);
  try {
    await client.updateValues(range, [cells]);
  } catch (error) {
    // 毎回グリッドの大きさを調べるとクォータを使うため、拒否されたときだけ確かめる
    if (
      !(error instanceof SheetsApiError) ||
      error.reason !== "invalid_request"
    ) {
      throw error;
    }
    const { sheets } = await client.getSpreadsheetMeta();
    // 値の読み書きと同じく、シート名の大文字小文字を区別せずに探す
    const grid = sheets.find(
      ({ title }) => title.toLowerCase() === sheetName.toLowerCase(),
    );
    if (!grid || grid.rowCount >= rowNumber) throw error;
    await growRows(client, grid.title, rowNumber);
    await client.updateValues(range, [cells]);
  }
}

/** 行をまとめて足す。セル数の上限などで拒否されれば、必要な行だけを足す。 */
async function growRows(
  client: SheetsClient,
  sheetName: string,
  rowNumber: number,
): Promise<void> {
  try {
    await client.ensureGridSize(sheetName, {
      minRows: rowNumber + ROW_GROWTH - 1,
    });
  } catch (error) {
    if (
      !(error instanceof SheetsApiError) ||
      error.reason !== "invalid_request"
    ) {
      throw error;
    }
    await client.ensureGridSize(sheetName, { minRows: rowNumber });
  }
}
