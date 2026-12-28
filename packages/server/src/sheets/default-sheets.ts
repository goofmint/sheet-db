import type { ColumnMetadata } from "@sheetdb/shared";
import { RESERVED_COLUMN_METADATA } from "../schema/index.ts";
import type { SheetsClient } from "./client.ts";
import { readHeader, type SheetHeader } from "./reader.ts";
import { addColumns, createSheet } from "./schema-writer.ts";

/** 既定シートの固有カラム（設計 §2.3〜§2.5）。全シート共通の予約カラムは含まない。 */
export const DEFAULT_SHEETS = {
  _Users: {
    username: { type: "string", required: true, unique: true },
    email: { type: "string", unique: true },
    emailVerified: { type: "boolean", default: false },
    _password_hash: { type: "string" },
    authData: { type: "object" },
  },
  _Groups: {
    name: { type: "string", required: true, unique: true },
    users: { type: "array", default: [] },
    groups: { type: "array", default: [] },
  },
  _Files: {
    name: { type: "string", required: true, unique: true },
    originalName: { type: "string" },
    url: { type: "string", required: true },
    size: { type: "number" },
    contentType: { type: "string" },
    storageKey: { type: "string", required: true },
    provider: { type: "string", required: true },
  },
} as const satisfies Record<string, Record<string, ColumnMetadata>>;

export type DefaultSheetName = keyof typeof DEFAULT_SHEETS;

export const DEFAULT_SHEET_NAMES = Object.keys(
  DEFAULT_SHEETS,
) as readonly DefaultSheetName[];

export function isDefaultSheet(name: string): name is DefaultSheetName {
  return Object.hasOwn(DEFAULT_SHEETS, name);
}

export interface DefaultSheetReport {
  sheetName: DefaultSheetName;
  /** シート自体を新しく作ったか。空の既存シートに見出しを書いた場合は false。 */
  created: boolean;
  /** 今回書き込んだカラム。新しく作ったシートでは全カラム。 */
  addedColumns: string[];
}

export interface EnsureDefaultSheetsOptions {
  /** 1 シートの準備が終わるたびに、その結果を渡して呼ぶ。 */
  onProgress?: (report: DefaultSheetReport) => void;
}

/**
 * 既定シートが無ければ作り、あれば不足しているカラムだけを、見出しとデータの右端に追加する。
 * 既存のカラム、メタデータ、データ行は変更しない。
 * 途中で失敗したらエラーをそのまま投げる。再実行すれば続きから補完する。
 * 追加位置は直前に読んだ見出しから決めるため、同時に実行しない。
 */
export async function ensureDefaultSheets(
  client: SheetsClient,
  { onProgress }: EnsureDefaultSheetsOptions = {},
): Promise<DefaultSheetReport[]> {
  const { sheets } = await client.getSpreadsheetMeta();
  const titles = new Set(sheets.map(({ title }) => title));
  const reports: DefaultSheetReport[] = [];
  for (const sheetName of DEFAULT_SHEET_NAMES) {
    const report = await ensureSheet(client, sheetName, titles.has(sheetName));
    reports.push(report);
    onProgress?.(report);
  }
  return reports;
}

async function ensureSheet(
  client: SheetsClient,
  sheetName: DefaultSheetName,
  exists: boolean,
): Promise<DefaultSheetReport> {
  const columns = DEFAULT_SHEETS[sheetName];
  const before: SheetHeader = exists
    ? await readHeader(client, sheetName)
    : { sheetName, columns: [], metadata: {} };
  // 見出しの無い既存のシートも、上書きしてよいかの判定を含めて createSheet に任せる
  const header = before.columns.some((column) => column !== "")
    ? before
    : await createSheet(client, sheetName, columns, {
        allowCreate: true,
        system: true,
      });
  const required = { ...RESERVED_COLUMN_METADATA, ...columns };
  const complete = Object.keys(required).every((name) =>
    header.columns.includes(name),
  );
  const { columns: after } = complete
    ? header
    : await addColumns(
        client,
        await skipUnnamedData(client, header),
        required,
        {
          allowAdd: true,
          system: true,
        },
      );
  const known = new Set(before.columns);
  return {
    sheetName,
    created: !exists,
    addedColumns: after.filter((column) => column !== "" && !known.has(column)),
  };
}

/**
 * 見出しより右にもデータがあれば、その列を名前の無い列として見出しに含める。
 * 既存のセルが、追加したカラム（`objectId` など）の値として読まれるのを防ぐ。
 */
export async function skipUnnamedData(
  client: SheetsClient,
  header: SheetHeader,
): Promise<SheetHeader> {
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
