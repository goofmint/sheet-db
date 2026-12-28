/* eslint-disable @typescript-eslint/require-await -- 同期の throw も reject に揃えるため、偽クライアントは async にする */
import { RESERVED_COLUMNS } from "@sheetdb/shared";
import { describe, expect, it, vi } from "vitest";
import { RESERVED_COLUMN_METADATA } from "../schema/index.ts";
import type { SheetsClient } from "./client.ts";
import { SheetsApiError } from "./errors.ts";
import { readHeader } from "./reader.ts";
import {
  addColumns,
  assertColumnName,
  assertSheetName,
  createSheet,
  inferColumnsFromValues,
} from "./schema-writer.ts";
import type { CellValue } from "./values.ts";

interface FakeSheet {
  cells: CellValue[][];
  rowCount: number;
  columnCount: number;
}

const sheet = (cells: CellValue[][] = [], columnCount = 26): FakeSheet => ({
  cells,
  rowCount: 1000,
  columnCount,
});

/** `updateValues` をグリッドの大きさまで検査しながら反映する、メモリ上のスプレッドシート。 */
function fakeClient(sheets: Record<string, FakeSheet> = {}) {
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

const allow = { allowCreate: true };
const reservedJson = RESERVED_COLUMNS.map((name) =>
  JSON.stringify(RESERVED_COLUMN_METADATA[name]),
);

describe("createSheet", () => {
  it("予約カラム、追加カラムの順に見出しとメタデータを書く", async () => {
    const { client, cells } = fakeClient();
    const header = await createSheet(
      client,
      "Posts",
      { title: { type: "string", required: true }, memo: {} },
      allow,
    );
    expect(cells("Posts")).toEqual([
      [...RESERVED_COLUMNS, "title", "memo"],
      [...reservedJson, '{"type":"string","required":true}', "{}"],
    ]);
    expect(header).toEqual(await readHeader(client, "Posts"));
    expect(client.updateValues).toHaveBeenCalledTimes(1);
  });

  it("カラムが多ければ、その数に合わせた大きさで作る", async () => {
    const { client } = fakeClient();
    const extra = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`c${i}`, {}]),
    );
    const { columns } = await createSheet(client, "Posts", extra, allow);
    expect(columns).toHaveLength(32);
    expect(client.addSheet).toHaveBeenCalledWith("Posts", {
      rows: 1000,
      cols: 32,
    });
  });

  it("system なら予約された名前を使え、予約カラムは重複せず固定メタデータになる", async () => {
    const { client, cells } = fakeClient();
    await createSheet(
      client,
      "_Users",
      { objectId: { type: "number" }, _password_hash: { type: "string" } },
      { ...allow, system: true },
    );
    expect(cells("_Users")).toEqual([
      [...RESERVED_COLUMNS, "_password_hash"],
      [...reservedJson, '{"type":"string"}'],
    ]);
  });

  it.each([
    ["作成が禁止されている", "Posts", {}, false, 141],
    ["シート名が予約されている", "_Posts", {}, true, 103],
    ["カラム名が予約されている", "Posts", { _x: {} }, true, 105],
    ["予約カラムを指定した", "Posts", { objectId: {} }, true, 105],
  ])("%s場合は何も変更しない", async (_, name, extra, allowCreate, code) => {
    const { client } = fakeClient();
    await expect(
      createSheet(client, name, extra, { allowCreate }),
    ).rejects.toMatchObject({ code });
    expect(client.addSheet).not.toHaveBeenCalled();
  });

  it("応答が失われて重複エラーになっても、空のシートに見出しを書く", async () => {
    const { client, cells } = fakeClient({ Posts: sheet([], 5) });
    const header = await createSheet(
      client,
      "Posts",
      { title: { type: "string" } },
      allow,
    );
    expect(header.columns).toEqual([...RESERVED_COLUMNS, "title"]);
    expect(cells("Posts")[0]).toEqual(header.columns);
  });

  it("見出しのある既存のシートは変更しない", async () => {
    const { client } = fakeClient({
      Posts: sheet([
        ["objectId", "score"],
        ["", '{"type":"number"}'],
      ]),
    });
    const header = await createSheet(client, "Posts", { title: {} }, allow);
    expect(header.columns).toEqual(["objectId", "score"]);
    expect(client.getSheetValues).not.toHaveBeenCalled();
    expect(client.updateValues).not.toHaveBeenCalled();
  });

  it("データがあって見出しの無いシートは 142 にする", async () => {
    const { client } = fakeClient({ Posts: sheet([[], [], ["a"]]) });
    await expect(createSheet(client, "Posts", {}, allow)).rejects.toMatchObject(
      { code: 142 },
    );
    expect(client.updateValues).not.toHaveBeenCalled();
  });

  it("計算結果が空の数式だけがあるシートも上書きしない", async () => {
    const { client } = fakeClient({ Posts: sheet([[""]]) });
    client.getSheetValues.mockImplementation((_, options) =>
      Promise.resolve([[options?.formulas ? '=""' : ""]]),
    );
    await expect(createSheet(client, "Posts", {}, allow)).rejects.toMatchObject(
      { code: 142 },
    );
    expect(client.updateValues).not.toHaveBeenCalled();
  });

  it("大文字小文字だけが違うシートがあれば 103 にする", async () => {
    const { client } = fakeClient({ posts: sheet() });
    await expect(createSheet(client, "Posts", {}, allow)).rejects.toMatchObject(
      { code: 103 },
    );
  });

  it.each(["invalid_request", "server_error"] as const)(
    "シートが無いまま %s で失敗したら、そのエラーを投げる",
    async (reason) => {
      const { client } = fakeClient();
      const error = new SheetsApiError(reason);
      client.addSheet.mockRejectedValue(error);
      await expect(createSheet(client, "Posts", {}, allow)).rejects.toBe(error);
      expect(client.updateValues).not.toHaveBeenCalled();
    },
  );
});

describe("addColumns", () => {
  const existing = () =>
    fakeClient({
      Posts: sheet([["objectId", "", "名前"], [], ["abcdefghi1", "", "x"]], 3),
    });

  it("グリッドを広げて右端に追加し、既存のセルは変更しない", async () => {
    const { client, cells } = existing();
    const header = await addColumns(
      client,
      await readHeader(client, "Posts"),
      { 名前: { type: "number" }, score: { type: "number" }, memo: {} },
      { allowAdd: true },
    );
    expect(client.ensureGridSize).toHaveBeenCalledWith("Posts", {
      minRows: 2,
      minCols: 5,
    });
    expect(cells("Posts")).toEqual([
      ["objectId", "", "名前", "score", "memo"],
      ["", "", "", '{"type":"number"}', "{}"],
      ["abcdefghi1", "", "x"],
    ]);
    expect(header).toEqual(await readHeader(client, "Posts"));
  });

  it("追加するカラムが無ければ、禁止されていても見出しをそのまま返す", async () => {
    const { client } = existing();
    const header = await readHeader(client, "Posts");
    await expect(
      addColumns(client, header, { 名前: {} }, { allowAdd: false }),
    ).resolves.toBe(header);
    expect(client.ensureGridSize).not.toHaveBeenCalled();
  });

  it.each([
    ["追加が禁止されている", { score: {} }, false, 119],
    ["名前が予約されている", { _public_read: {} }, true, 105],
    ["名前が空の", { "": {} }, true, 105],
  ])("%s場合は何も変更しない", async (_, columns, allowAdd, code) => {
    const { client } = existing();
    const header = await readHeader(client, "Posts");
    await expect(
      addColumns(client, header, columns, { allowAdd }),
    ).rejects.toMatchObject({ code });
    expect(client.ensureGridSize).not.toHaveBeenCalled();
    expect(client.updateValues).not.toHaveBeenCalled();
  });

  it("system なら不足している予約カラムを固定メタデータで補える", async () => {
    const { client } = existing();
    const header = await addColumns(
      client,
      await readHeader(client, "Posts"),
      RESERVED_COLUMN_METADATA,
      { allowAdd: true, system: true },
    );
    expect(header.columns).toEqual([
      "objectId",
      "",
      "名前",
      ...RESERVED_COLUMNS.slice(1),
    ]);
    expect(header.metadata).toMatchObject(RESERVED_COLUMN_METADATA);
  });
});

describe("inferColumnsFromValues", () => {
  it("未知のカラムだけを型付きで返す", () => {
    expect(
      inferColumnsFromValues(
        {
          objectId: "abcdefghi1",
          _public_read: true,
          _password_hash: "x",
          known: 1,
          title: "a",
          score: 1,
          done: false,
          at: { __type: "Date", iso: "2026-01-02T03:04:05.000Z" },
          tags: [],
          location: { __type: "GeoPoint", latitude: 1, longitude: 2 },
          nothing: null,
        },
        ["known", "_password_hash"],
      ),
    ).toEqual({
      title: { type: "string" },
      score: { type: "number" },
      done: { type: "boolean" },
      at: { type: "date" },
      tags: { type: "array" },
      location: { type: "geopoint" },
      nothing: {},
    });
  });

  it.each(["_secret", ""])("使えない名前 %j は 105 にする", (name) => {
    expect(() => inferColumnsFromValues({ [name]: 1 }, ["title", ""])).toThrow(
      expect.objectContaining({ code: 105 }),
    );
  });

  it("不正な値のエラーにはカラム名を付ける", () => {
    expect(() =>
      inferColumnsFromValues({ at: { __type: "Date", iso: "x" } }, []),
    ).toThrow(expect.objectContaining({ code: 111, column: "at" }));
  });
});

describe("名前の検証", () => {
  it.each(["Posts", "a1_b", "a".repeat(100)])("%s を許可する", (name) => {
    expect(() => assertSheetName(name)).not.toThrow();
    expect(() => assertColumnName(name)).not.toThrow();
  });

  it.each(["", "1a", "a-b", "a b", "投稿", "a\n", "__proto__"])(
    "%j は system でも拒否する",
    (name) => {
      expect(() => assertSheetName(name, { system: true })).toThrow(
        expect.objectContaining({ code: 103 }),
      );
      expect(() => assertColumnName(name, { system: true })).toThrow(
        expect.objectContaining({ code: 105 }),
      );
    },
  );

  it("100 文字を超えるシート名は拒否する", () => {
    expect(() => assertSheetName("a".repeat(101))).toThrow(
      expect.objectContaining({ code: 103 }),
    );
  });

  it("_ 始まりは system だけが使える", () => {
    expect(() => assertSheetName("_Users", { system: true })).not.toThrow();
    expect(() =>
      assertColumnName("_password_hash", { system: true }),
    ).not.toThrow();
    expect(() => assertSheetName("_Users")).toThrow();
    expect(() => assertColumnName("_password_hash")).toThrow();
  });
});
