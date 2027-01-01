/* eslint-disable @typescript-eslint/require-await -- 同期の throw も reject に揃えるため、偽クライアントは async にする */
import { vi } from "vitest";
import type { SheetsClient } from "../src/sheets/client.ts";
import { SheetsApiError } from "../src/sheets/errors.ts";
import type { CellValue } from "../src/sheets/values.ts";

export interface FakeSheet {
  cells: CellValue[][];
  rowCount: number;
  columnCount: number;
}

export const sheet = (
  cells: CellValue[][] = [],
  columnCount = 26,
): FakeSheet => ({
  cells,
  rowCount: 1000,
  columnCount,
});

/** Sheets API と同じく、末尾の空セルと空行を省いた複製を返す。 */
function trimmed(cells: CellValue[][]): CellValue[][] {
  const rows = cells.map((row) =>
    row.slice(0, row.findLastIndex((cell) => cell !== "") + 1),
  );
  return rows.slice(0, rows.findLastIndex((row) => row.length > 0) + 1);
}

/**
 * 書き込みをグリッドの大きさまで検査しながら反映する、メモリ上のスプレッドシート。
 * シート名は大文字小文字を区別する。区別しない実際の API との違いは、`createSheetsClient` が
 * `getSheetValues` で吸収する。
 */
export function fakeClient(sheets: Record<string, FakeSheet> = {}) {
  const store = new Map(Object.entries(sheets));
  const get = (name: string) => {
    const found = store.get(name);
    if (!found) throw new SheetsApiError("invalid_request", 400);
    return found;
  };
  const props = (title: string) => {
    const { rowCount, columnCount } = get(title);
    return { sheetId: 1, title, rowCount, columnCount };
  };
  const nameOf = (range: string) =>
    (range.split("!")[0] ?? "").replaceAll("'", "");
  const unused = () => Promise.reject(new Error("not used"));

  const write = (range: string, values: CellValue[][]) => {
    const target = get(nameOf(range));
    const [, letters = "", row] = /!([A-Z]+)(\d+)(?::|$)/.exec(range) ?? [];
    const start =
      [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
    const top = Number(row) - 1;
    if (top + values.length > target.rowCount) {
      throw new SheetsApiError("invalid_request", 400);
    }
    values.forEach((row, y) => {
      if (start + row.length > target.columnCount) {
        throw new SheetsApiError("invalid_request", 400);
      }
      while (target.cells.length <= top + y) target.cells.push([]);
      const cells = target.cells[top + y] ?? [];
      while (cells.length < start) cells.push("");
      cells.splice(start, row.length, ...row);
    });
  };

  const client = {
    getValues: vi.fn<SheetsClient["getValues"]>(async (range) =>
      get(nameOf(range)).cells.slice(0, 2),
    ),
    batchGetValues: vi.fn<SheetsClient["batchGetValues"]>(async (ranges) =>
      ranges.map((range) => trimmed(get(nameOf(range)).cells.slice(0, 2))),
    ),
    getSheetValues: vi.fn<SheetsClient["getSheetValues"]>(async (name) =>
      trimmed(get(name).cells),
    ),
    updateValues: vi.fn<SheetsClient["updateValues"]>(async (range, values) =>
      write(range, values),
    ),
    batchUpdateValues: vi.fn<SheetsClient["batchUpdateValues"]>(
      async (data) => {
        for (const { range, values } of data) write(range, values);
      },
    ),
    /** 行全体の範囲（`'Sheet'!3:3`）だけに対応する。 */
    clearValues: vi.fn<SheetsClient["clearValues"]>(async (range) => {
      const row = Number(/!(\d+):\1$/.exec(range)?.[1]);
      get(nameOf(range)).cells[row - 1]?.fill("");
    }),
    getSpreadsheetMeta: vi.fn<SheetsClient["getSpreadsheetMeta"]>(async () => ({
      timeZone: "UTC",
      sheets: [...store.keys()].map(props),
    })),
    addSheet: vi.fn<SheetsClient["addSheet"]>(async (title, size) => {
      const lower = title.toLowerCase();
      if ([...store.keys()].some((name) => name.toLowerCase() === lower)) {
        throw new SheetsApiError("invalid_request", 400);
      }
      store.set(title, sheet([], size?.cols));
      return props(title);
    }),
    appendColumns: unused,
    ensureGridSize: vi.fn<SheetsClient["ensureGridSize"]>(
      async (name, { minRows = 0, minCols = 0 }) => {
        const target = get(name);
        target.rowCount = Math.max(target.rowCount, minRows);
        target.columnCount = Math.max(target.columnCount, minCols);
        return props(name);
      },
    ),
  } satisfies SheetsClient;
  return { client, cells: (name: string) => get(name).cells };
}
