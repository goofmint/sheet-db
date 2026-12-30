import { describe, expect, it, vi } from "vitest";
import { MetadataError } from "../schema/index.ts";
import type { SheetsClient } from "./client.ts";
import { SheetsApiError } from "./errors.ts";
import { readHeader, readSheet } from "./reader.ts";
import type { CellValue } from "./values.ts";

const ID1 = "abcdefghi1";
const ID2 = "abcdefghi2";

function fakeClient(grid: CellValue[][]) {
  const unused = () => Promise.reject(new Error("not used"));
  return {
    getValues: vi.fn<SheetsClient["getValues"]>(() =>
      Promise.resolve(grid.slice(0, 2)),
    ),
    batchGetValues: unused,
    getSheetValues: vi.fn<SheetsClient["getSheetValues"]>(() =>
      Promise.resolve(grid),
    ),
    updateValues: unused,
    batchUpdateValues: unused,
    clearValues: unused,
    getSpreadsheetMeta: unused,
    addSheet: unused,
    appendColumns: unused,
    ensureGridSize: unused,
  } satisfies SheetsClient;
}

const read = (grid: CellValue[][]) => readSheet(fakeClient(grid), "Posts");

describe("readSheet", () => {
  it("型に従って値を復元し、ACL カラムも返す", async () => {
    const client = fakeClient([
      ["objectId", "createdAt", "_public_read", "_users_read", "score"],
      ["", "", "", "", '{"type":"number"}'],
      [ID1, "2026-01-02T03:04:05.000Z", true, '["u1"]', "42"],
    ]);
    const snapshot = await readSheet(client, "Posts");
    expect(client.getSheetValues.mock.calls).toEqual([["Posts"]]);
    expect(client.getValues).not.toHaveBeenCalled();
    expect(snapshot).toMatchObject({
      sheetName: "Posts",
      columns: [
        "objectId",
        "createdAt",
        "_public_read",
        "_users_read",
        "score",
      ],
      metadata: { score: { type: "number" }, _public_read: { default: false } },
      skipped: [],
      rowCount: 3,
    });
    expect(snapshot.rows).toEqual([
      {
        rowNumber: 3,
        objectId: ID1,
        values: {
          objectId: ID1,
          createdAt: "2026-01-02T03:04:05.000Z",
          _public_read: true,
          _users_read: ["u1"],
          score: 42,
        },
        errors: [],
      },
    ]);
  });

  it("途中の空欄行を除いても行番号を詰めない", async () => {
    const snapshot = await read([
      ["objectId", "title"],
      [],
      [ID1, "a"],
      [],
      ["", ""],
      [ID2],
    ]);
    expect(snapshot.rows.map(({ rowNumber }) => rowNumber)).toEqual([3, 6]);
    expect(snapshot.rows[1]?.values).toEqual({ objectId: ID2 });
    expect(snapshot.skipped).toEqual([]);
    expect(snapshot.rowCount).toBe(6);
  });

  it("末尾の空欄行が省かれた結果では、返された最後の行を最終行とする", async () => {
    const snapshot = await read([["objectId"], [], [ID1]]);
    expect(snapshot.rowCount).toBe(3);
  });

  it.each([
    ["空のシート", []],
    ["ヘッダー行だけのシート", [["objectId"]]],
    ["データの無いシート", [["objectId"], ['{"type":"string"}']]],
  ])("%sの最終行は 2 とする", async (_name, grid) => {
    expect(await read(grid)).toMatchObject({
      rows: [],
      skipped: [],
      rowCount: 2,
    });
  });

  it("objectId で識別できない行を理由とともに分ける", async () => {
    const snapshot = await read([
      ["objectId", "", "title"],
      [],
      ["", "", "no id"],
      ["short", "", "bad id"],
      [ID1, "", "first"],
      [ID1, "", "second"],
      ["", "カラム名の無い列だけ"],
      ["", "", 0],
      ["", "", false],
      ["", "", " "],
    ]);
    expect(snapshot.rows.map(({ values }) => values.title)).toEqual(["first"]);
    expect(snapshot.skipped).toEqual([
      { rowNumber: 3, reason: "missing_object_id" },
      { rowNumber: 4, reason: "invalid_object_id" },
      { rowNumber: 6, reason: "duplicate_object_id" },
      { rowNumber: 7, reason: "missing_object_id" },
      { rowNumber: 8, reason: "missing_object_id" },
      { rowNumber: 9, reason: "missing_object_id" },
      { rowNumber: 10, reason: "missing_object_id" },
    ]);
    expect(snapshot.rowCount).toBe(10);
  });

  it("objectId カラムが無ければ全行を分ける", async () => {
    const snapshot = await read([["title"], [], ["a"]]);
    expect(snapshot.rows).toEqual([]);
    expect(snapshot.skipped).toEqual([
      { rowNumber: 3, reason: "missing_object_id" },
    ]);
  });

  it("変換できないセルがあっても行を残し、エラーにセルの内容を含めない", async () => {
    const snapshot = await read([
      ["objectId", "score", "title"],
      ["", '{"type":"number"}'],
      [ID1, "SENSITIVE", "a"],
    ]);
    const [row] = snapshot.rows;
    expect(row?.values).toEqual({ objectId: ID1, title: "a" });
    expect(row?.errors.map(({ column }) => column)).toEqual(["score"]);
    expect(row?.errors[0]?.message).not.toContain("SENSITIVE");
  });

  it("取得の失敗をそのまま投げる", async () => {
    const error = new SheetsApiError("rate_limited", 429);
    const client = fakeClient([]);
    client.getSheetValues.mockRejectedValue(error);
    await expect(readSheet(client, "Posts")).rejects.toBe(error);
  });
});

describe("readHeader", () => {
  it("先頭 2 行だけを取得する", async () => {
    const client = fakeClient([["objectId", "title"], [], [ID1, "a"]]);
    expect(await readHeader(client, "It's")).toEqual({
      sheetName: "It's",
      columns: ["objectId", "title"],
      metadata: {
        objectId: { type: "string", required: true, unique: true },
        title: {},
      },
    });
    expect(client.getValues.mock.calls).toEqual([["'It''s'!1:2"]]);
    expect(client.getSheetValues).not.toHaveBeenCalled();
  });

  it("カラム名の空白を除き、空のカラム名の列は位置だけ残す", async () => {
    const client = fakeClient([
      [" objectId ", "", "  ", "_custom", 2026],
      ["", "not json", "", '{"type":"string"}', '{"min":1}'],
    ]);
    const { columns, metadata } = await readHeader(client, "Posts");
    expect(columns).toEqual(["objectId", "", "", "_custom", "2026"]);
    expect(Object.keys(metadata).sort()).toEqual([
      "2026",
      "_custom",
      "objectId",
    ]);
    expect(metadata["2026"]).toEqual({ min: 1 });
  });

  it.each<[string, CellValue[][], string]>([
    ["重複したカラム名", [["title", "", " title"]], "title"],
    ["不正な JSON", [["title"], ["{"]], "title"],
    ["JSON オブジェクトでないメタデータ", [["score"], [5]], "score"],
  ])("%sはカラム名付きの MetadataError にする", async (_name, grid, column) => {
    const error: unknown = await readHeader(fakeClient(grid), "Posts").catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MetadataError);
    expect(error).toMatchObject({ column });
  });

  it("大文字小文字の違うカラム名は別のカラムとして扱う", async () => {
    const client = fakeClient([["title", "Title"]]);
    expect((await readHeader(client, "Posts")).columns).toEqual([
      "title",
      "Title",
    ]);
  });
});
