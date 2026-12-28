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

/** `updateValues` をグリッドの大きさまで検査しながら反映する、メモリ上のスプレッドシート。 */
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

  const client = {
    getValues: vi.fn<SheetsClient["getValues"]>(async (range) =>
      get(nameOf(range)).cells.slice(0, 2),
    ),
    getSheetValues: vi.fn<SheetsClient["getSheetValues"]>(
      async (name) => get(name).cells,
    ),
    updateValues: vi.fn<SheetsClient["updateValues"]>(async (range, values) => {
      const target = get(nameOf(range));
      const letters = /!([A-Z]+)1:/.exec(range)?.[1] ?? "";
      const start =
        [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
      values.forEach((row, y) => {
        if (start + row.length > target.columnCount) {
          throw new SheetsApiError("invalid_request", 400);
        }
        const cells = (target.cells[y] ??= []);
        while (cells.length < start) cells.push("");
        cells.splice(start, row.length, ...row);
      });
    }),
    batchUpdateValues: unused,
    clearValues: unused,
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
      async (name, { minCols = 0 }) => {
        const target = get(name);
        target.columnCount = Math.max(target.columnCount, minCols);
        return props(name);
      },
    ),
  } satisfies SheetsClient;
  return { client, cells: (name: string) => get(name).cells };
}
