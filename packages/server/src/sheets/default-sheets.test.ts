import { RESERVED_COLUMNS } from "@sheetdb/shared";
import { describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { RESERVED_COLUMN_METADATA } from "../schema/index.ts";
import {
  DEFAULT_SHEET_NAMES,
  DEFAULT_SHEETS,
  ensureDefaultSheets,
  isDefaultSheet,
} from "./default-sheets.ts";
import { SheetsApiError } from "./errors.ts";
import { readHeader, readSheet } from "./reader.ts";

const allColumns = (name: keyof typeof DEFAULT_SHEETS) => [
  ...RESERVED_COLUMNS,
  ...Object.keys(DEFAULT_SHEETS[name]),
];

const unchanged = DEFAULT_SHEET_NAMES.map((sheetName) => ({
  sheetName,
  created: false,
  addedColumns: [],
}));

describe("ensureDefaultSheets", () => {
  it("空のスプレッドシートに 3 シートを全カラム付きで作る", async () => {
    const { client } = fakeClient();
    const onProgress = vi.fn();
    const reports = await ensureDefaultSheets(client, { onProgress });

    expect(reports).toEqual(
      (["_Users", "_Groups", "_Files"] as const).map((sheetName) => ({
        sheetName,
        created: true,
        addedColumns: allColumns(sheetName),
      })),
    );
    expect(onProgress.mock.calls).toEqual(reports.map((report) => [report]));
    for (const name of DEFAULT_SHEET_NAMES) {
      expect(await readHeader(client, name)).toEqual({
        sheetName: name,
        columns: allColumns(name),
        metadata: { ...RESERVED_COLUMN_METADATA, ...DEFAULT_SHEETS[name] },
      });
    }
  });

  it("2 回目は何も書き込まない", async () => {
    const { client } = fakeClient();
    await ensureDefaultSheets(client);
    client.addSheet.mockClear();
    client.updateValues.mockClear();
    client.ensureGridSize.mockClear();

    expect(await ensureDefaultSheets(client)).toEqual(unchanged);
    expect(client.addSheet).not.toHaveBeenCalled();
    expect(client.updateValues).not.toHaveBeenCalled();
    expect(client.ensureGridSize).not.toHaveBeenCalled();
  });

  it("既存の _Users には不足している authData だけを追加する", async () => {
    const columns = allColumns("_Users").filter((name) => name !== "authData");
    // username の制約は既定と異なるが、書き換えない
    const metadata = columns.map((name) =>
      name === "username" ? '{"type":"string"}' : "",
    );
    const row = ["abcdefghi1", "", "", true];
    const { client, cells } = fakeClient({
      _Users: sheet([[...columns], [...metadata], [...row]], columns.length),
    });

    const [users] = await ensureDefaultSheets(client);
    expect(users).toEqual({
      sheetName: "_Users",
      created: false,
      addedColumns: ["authData"],
    });
    expect(cells("_Users")).toEqual([
      [...columns, "authData"],
      [...metadata, '{"type":"object","unique":true}'],
      row,
    ]);
  });

  it("既存のシートに無い予約カラムも、独自のカラムの右に追加する", async () => {
    const { client, cells } = fakeClient({
      _Groups: sheet([["name", "", "メモ"]]),
    });
    const [, groups] = await ensureDefaultSheets(client);
    const added = [...RESERVED_COLUMNS, "users", "groups"];
    expect(groups?.addedColumns).toEqual(added);
    expect(cells("_Groups")[0]).toEqual(["name", "", "メモ", ...added]);
  });

  it("見出しの外にあるデータを、追加したカラムの値にしない", async () => {
    const { client, cells } = fakeClient({
      _Groups: sheet([["name"], [], ["team", "abcdefghij"]], 2),
    });
    await ensureDefaultSheets(client);
    expect(cells("_Groups")[0]?.slice(0, 3)).toEqual(["name", "", "objectId"]);
    expect(cells("_Groups")[2]).toEqual(["team", "abcdefghij"]);
    expect(await readSheet(client, "_Groups")).toMatchObject({
      rows: [],
      skipped: [{ rowNumber: 3, reason: "missing_object_id" }],
    });
    expect(await ensureDefaultSheets(client)).toEqual(unchanged);
  });

  it("空の既存シートには見出しを書く", async () => {
    const { client, cells } = fakeClient({ _Files: sheet([], 5) });
    const reports = await ensureDefaultSheets(client);
    expect(reports[2]).toEqual({
      sheetName: "_Files",
      created: false,
      addedColumns: allColumns("_Files"),
    });
    expect(cells("_Files")[0]).toEqual(allColumns("_Files"));
  });

  it("データだけがある既存シートは 142 にして書き込まない", async () => {
    const { client, cells } = fakeClient({ _Users: sheet([[], [], ["a"]]) });
    await expect(ensureDefaultSheets(client)).rejects.toMatchObject({
      code: 142,
    });
    expect(cells("_Users")).toEqual([[], [], ["a"]]);
    expect(client.updateValues).not.toHaveBeenCalled();
  });

  it("途中で失敗したらエラーを投げ、再実行で残りを補完する", async () => {
    const { client } = fakeClient();
    const error = new SheetsApiError("server_error", 503);
    const update = client.updateValues.getMockImplementation();
    client.updateValues
      .mockImplementationOnce((...args) => update!(...args))
      .mockRejectedValueOnce(error);
    const onProgress = vi.fn();

    await expect(ensureDefaultSheets(client, { onProgress })).rejects.toBe(
      error,
    );
    expect(onProgress).toHaveBeenCalledTimes(1);

    // _Groups はシートだけが作られ、見出しが無い状態で残っている
    expect(await ensureDefaultSheets(client)).toEqual([
      { sheetName: "_Users", created: false, addedColumns: [] },
      {
        sheetName: "_Groups",
        created: false,
        addedColumns: allColumns("_Groups"),
      },
      {
        sheetName: "_Files",
        created: true,
        addedColumns: allColumns("_Files"),
      },
    ]);
  });
});

describe("isDefaultSheet", () => {
  it.each(DEFAULT_SHEET_NAMES)("%s は既定シート", (name) => {
    expect(isDefaultSheet(name)).toBe(true);
  });

  it.each(["Posts", "_users", "_Roles", "toString", ""])(
    "%j は既定シートではない",
    (name) => {
      expect(isDefaultSheet(name)).toBe(false);
    },
  );
});
