import { describe, expect, it } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { RESERVED_COLUMN_METADATA } from "../schema/index.ts";
import { SheetsApiError } from "../sheets/index.ts";
import { getSchema, listSchemas } from "./index.ts";

const BASE = {
  objectId: { type: "String" },
  createdAt: { type: "Date" },
  updatedAt: { type: "Date" },
  ACL: { type: "ACL" },
};

/** カラム名と 2 行目の内容からシートを作る。予約カラムを先頭に置く。 */
function table(columns: Record<string, unknown> = {}) {
  const reserved = Object.keys(RESERVED_COLUMN_METADATA);
  return sheet([
    [...reserved, ...Object.keys(columns)],
    [
      ...reserved.map(() => ""),
      ...Object.values(columns).map((cell) =>
        typeof cell === "string" ? cell : JSON.stringify(cell),
      ),
    ],
    ["row0000001"],
  ]);
}

describe("getSchema", () => {
  it("すべての型を Parse の型名にし、ACL カラムを ACL にまとめる", async () => {
    const { client } = fakeClient({
      Post: table({
        s: { type: "string" },
        n: { type: "number" },
        b: { type: "boolean" },
        d: { type: "date" },
        a: { type: "array" },
        o: { type: "object" },
        p: { type: "pointer" },
        f: { type: "file" },
        g: { type: "geopoint" },
        untyped: "",
      }),
    });
    expect(await getSchema(client, "Post")).toEqual({
      className: "Post",
      fields: {
        ...BASE,
        s: { type: "String" },
        n: { type: "Number" },
        b: { type: "Boolean" },
        d: { type: "Date" },
        a: { type: "Array" },
        o: { type: "Object" },
        p: { type: "Pointer" },
        f: { type: "File" },
        g: { type: "GeoPoint" },
        untyped: {},
      },
    });
  });

  it("必須と既定値を付け、Parse に無い制約は返さない", async () => {
    const pointer = {
      __type: "Pointer",
      className: "_User",
      objectId: "alice00001",
    };
    const { client } = fakeClient({
      Post: table({
        score: { type: "number", required: true, default: 0, min: 0, max: 9 },
        done: { type: "boolean", required: false, default: false },
        code: { type: "string", unique: true, format: "^a", default: null },
        owner: { type: "pointer", default: pointer },
      }),
    });
    const { fields } = await getSchema(client, "Post");
    expect(fields).toEqual({
      ...BASE,
      score: { type: "Number", required: true, defaultValue: 0 },
      done: { type: "Boolean", defaultValue: false },
      code: { type: "String" },
      owner: { type: "Pointer", defaultValue: pointer },
    });
  });

  it("`_` 始まりのカラムを除き、ACL という名前のカラムより共通のフィールドを優先する", async () => {
    const { client } = fakeClient({
      _Users: table({
        username: { type: "string", required: true },
        _password_hash: { type: "string" },
        ACL: { type: "string" },
        constructor: { type: "string" },
      }),
    });
    expect(await getSchema(client, "_User")).toEqual({
      className: "_User",
      fields: {
        ...BASE,
        username: { type: "String", required: true },
        constructor: { type: "String" },
      },
    });
  });

  it("`_Role` の groups は、`/roles` と同じく roles として返す", async () => {
    const columns = { groups: { type: "array", default: [] } };
    const { client } = fakeClient({
      _Groups: table(columns),
      Post: table(columns),
    });
    const field = { type: "Array", defaultValue: [] };
    expect((await getSchema(client, "_Role")).fields).toEqual({
      ...BASE,
      roles: field,
    });
    expect((await getSchema(client, "Post")).fields).toEqual({
      ...BASE,
      groups: field,
    });
  });

  it("見出しの無いシートは、共通のフィールドだけを返す", async () => {
    const { client } = fakeClient({ Empty: sheet() });
    expect(await getSchema(client, "Empty")).toEqual({
      className: "Empty",
      fields: BASE,
    });
  });

  it.each(["Missing", "post", "_Role", "Chart"])(
    "シートの無いクラス %s は 101",
    async (className) => {
      const { client } = fakeClient({ Post: table(), Chart: sheet([], 0) });
      await expect(getSchema(client, className)).rejects.toMatchObject({
        code: 101,
        message: `Class ${className} does not exist.`,
      });
      expect(client.batchGetValues).not.toHaveBeenCalled();
    },
  );

  it.each(["_Users", "_Groups", "_Files", "_Session", "1st", "メモ"])(
    "使えないクラス名 %s は、シートを読まずに 103",
    async (className) => {
      const { client } = fakeClient({ [className]: table() });
      await expect(getSchema(client, className)).rejects.toMatchObject({
        code: 103,
      });
      expect(client.getSpreadsheetMeta).not.toHaveBeenCalled();
    },
  );
});

describe("listSchemas", () => {
  it("公開するクラスだけを、1 回の読み取りでシートの並び順に返す", async () => {
    const { client } = fakeClient({
      Post: table({ title: { type: "string" } }),
      _Users: table(),
      _Groups: table(),
      _Files: table(),
      _Internal: table({ broken: "{" }),
      メモ: sheet([["a"], ["{"]]),
      Chart: sheet([], 0),
      Comment: table(),
    });
    expect(await listSchemas(client)).toEqual([
      { className: "Post", fields: { ...BASE, title: { type: "String" } } },
      { className: "_User", fields: BASE },
      { className: "_Role", fields: BASE },
      { className: "Comment", fields: BASE },
    ]);
    expect(client.batchGetValues).toHaveBeenCalledTimes(1);
  });

  it("公開するクラスが無ければ空配列", async () => {
    const { client } = fakeClient({ _Files: table() });
    expect(await listSchemas(client)).toEqual([]);
  });

  it("1 シートでもメタデータが不正なら、シート名を示して 142", async () => {
    const { client } = fakeClient({
      Post: table(),
      Bad: table({ title: "{" }),
    });
    await expect(listSchemas(client)).rejects.toMatchObject({
      code: 142,
      message:
        'Invalid metadata for column "title": Invalid JSON (sheet "Bad")',
    });
  });

  it("取得の失敗はそのまま投げる", async () => {
    const { client } = fakeClient({ Post: table() });
    const error = new SheetsApiError("rate_limited", 429);
    client.batchGetValues.mockRejectedValue(error);
    await expect(listSchemas(client)).rejects.toBe(error);
  });
});
