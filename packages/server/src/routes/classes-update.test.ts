import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { ACL_COLUMNS, RESERVED_COLUMNS } from "@sheetdb/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { createApp } from "../app.ts";
import { createSession } from "../auth/index.ts";
import { ingestSheet } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs, sessions } from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";
import type { CellValue } from "../sheets/values.ts";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  MASTER_KEY,
  CONFIG_ENCRYPTION_KEY: btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  ),
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: crypto.randomUUID(),
};
const db = createDb(testEnv.DB);
const api = createParseApi();
const app = createApp({ parseApi: api });
const master = { "X-Parse-Master-Key": MASTER_KEY };

const OPEN = "public0001";
const OWNED = "private001";
const ALICE = "alice00001";
const BOB = "bob0000001";
const TIME = "2026-01-01T00:00:00.000Z";
const NOT_FOUND = { status: 404, body: { code: 101 } };
const COLUMNS = [...RESERVED_COLUMNS, "title", "score", "tags"];

let fake: ReturnType<typeof fakeClient>;

/** `COLUMNS` の並びのセル。 */
const line = (values: Record<string, CellValue>): CellValue[] =>
  COLUMNS.map((column) => values[column] ?? "");

beforeEach(async () => {
  for (const table of [cacheRows, cacheSheets, configs, sessions]) {
    await db.delete(table);
  }
  // 用意していないシートへのアクセスで、実際の API を呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  await setConfig(db, env, "spreadsheet_id", "update-test");
  const base = { createdAt: TIME, updatedAt: TIME };
  fake = fakeClient({
    Todo: sheet([
      [...COLUMNS],
      line({
        title: '{"type":"string","required":true,"unique":true}',
        score: '{"type":"number","max":10}',
        tags: '{"type":"array"}',
      }),
      line({
        ...base,
        objectId: OPEN,
        title: "a",
        score: 1,
        tags: '["x"]',
        _public_read: true,
        _public_update: true,
      }),
      line({
        ...base,
        objectId: OWNED,
        title: "b",
        _public_read: true,
        _users_update: `["${ALICE}"]`,
      }),
    ]),
  });
  await ingestSheet(fake.client, db, "Todo", { ttlSeconds: 1800 });
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });
});
afterEach(() => {
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

async function put(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const res = await app.request(
    `/parse/classes/${path}`,
    {
      method: "PUT",
      headers: {
        "X-Parse-Application-Id": APP_ID,
        "Content-Type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    env,
    createExecutionContext(),
  );
  const json: Record<string, unknown> = await res.json();
  return { status: res.status, body: json };
}

async function login(userObjectId: string) {
  const { token } = await createSession(db, { userObjectId, ttlSeconds: 60 });
  return { "X-Parse-Session-Token": token };
}

/** シートの指定行（1 始まり）を、カラム名をキーにして返す。 */
function rowOf(rowNumber: number): Record<string, CellValue> {
  const cells = fake.cells("Todo");
  return Object.fromEntries(
    (cells[0] ?? []).map((column, i) => [
      String(column),
      cells[rowNumber - 1]?.[i] ?? "",
    ]),
  );
}

function expectNothingWritten() {
  expect(fake.client.updateValues).not.toHaveBeenCalled();
  expect(fake.client.batchUpdateValues).not.toHaveBeenCalled();
}

describe("PUT /classes/:className/:objectId", () => {
  it("送ったフィールドだけを書き、updatedAt だけを返す", async () => {
    const before = rowOf(3);

    const { status, body } = await put(`Todo/${OPEN}`, { title: "new" });

    const row = rowOf(3);
    expect(status).toBe(200);
    expect(body).toEqual({ updatedAt: row.updatedAt });
    expect(row.updatedAt).not.toBe(TIME);
    expect(row).toEqual({
      ...before,
      title: "new",
      updatedAt: row.updatedAt,
    });
    // 変わるセル（title と updatedAt）だけを送る
    expect(fake.client.batchUpdateValues.mock.calls[0]?.[0]).toHaveLength(2);
  });

  it("日時は無視し、パスと同じ objectId は受け付ける", async () => {
    const { status, body } = await put(`Todo/${OPEN}`, {
      objectId: OPEN,
      createdAt: "2000-01-01T00:00:00.000Z",
      updatedAt: "2000-01-01T00:00:00.000Z",
    });

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["updatedAt"]);
    expect(rowOf(3)).toMatchObject({
      objectId: OPEN,
      createdAt: TIME,
      updatedAt: body.updatedAt,
      title: "a",
    });
    expect(body.updatedAt).not.toBe("2000-01-01T00:00:00.000Z");
  });

  it("原子操作は、適用後の値も返す", async () => {
    const { status, body } = await put(`Todo/${OPEN}`, {
      title: "new",
      score: { __op: "Increment", amount: 2 },
      tags: { __op: "AddUnique", objects: ["x", "y"] },
    });

    expect(status).toBe(200);
    expect(body).toEqual({
      updatedAt: rowOf(3).updatedAt,
      score: 3,
      tags: ["x", "y"],
    });
    expect(rowOf(3)).toMatchObject({ score: 3, tags: '["x","y"]' });
  });

  it("Delete したフィールドは返さない", async () => {
    const { status, body } = await put(`Todo/${OPEN}`, {
      score: { __op: "Delete" },
    });

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["updatedAt"]);
    expect(rowOf(3).score).toBe("");
  });

  it("原子操作の値は、読み取り権限が無くても返す", async () => {
    expect(
      await put(`Todo/${OPEN}`, { ACL: { "*": { update: true } } }),
    ).toMatchObject({ status: 200 });
    expect(rowOf(3)).toMatchObject({
      _public_read: false,
      _public_update: true,
    });

    expect(
      await put(`Todo/${OPEN}`, { score: { __op: "Increment", amount: 1 } }),
    ).toMatchObject({ status: 200, body: { score: 2 } });
  });

  it("本文が空なら updatedAt だけを更新する", async () => {
    const before = rowOf(3);

    const { status, body } = await put(`Todo/${OPEN}`, {});

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["updatedAt"]);
    expect(body.updatedAt).not.toBe(TIME);
    expect(rowOf(3)).toEqual({ ...before, updatedAt: body.updatedAt });
  });

  it("新しいフィールドのカラムを追加する", async () => {
    expect(await put(`Todo/${OPEN}`, { extra: 1 })).toMatchObject({
      status: 200,
    });
    expect(rowOf(1)).toHaveProperty("extra");
    expect(rowOf(2).extra).toBe('{"type":"number"}');
    expect(rowOf(3).extra).toBe(1);
  });

  it("カラムの追加が禁止されていれば 119", async () => {
    await setConfig(db, env, "allow_add_column_via_api", false);

    expect(await put(`Todo/${OPEN}`, { extra: 1 })).toMatchObject({
      status: 400,
      body: { code: 119 },
    });
    expectNothingWritten();
  });
});

describe("原子操作", () => {
  it.each([
    [
      "Increment（小数）",
      { score: { __op: "Increment", amount: -1.5 } },
      { score: -0.5 },
    ],
    [
      "Add",
      { tags: { __op: "Add", objects: ["x", { a: 1 }] } },
      { tags: ["x", "x", { a: 1 }] },
    ],
    [
      "Remove（全要素）",
      { tags: { __op: "Remove", objects: ["x"] } },
      { tags: [] },
    ],
    [
      "新しいカラムへの操作",
      {
        views: { __op: "Increment", amount: 1 },
        labels: { __op: "Add", objects: ["y"] },
      },
      { views: 1, labels: ["y"] },
    ],
  ])("%s を適用した値を返す", async (_, request, expected) => {
    const { status, body } = await put(`Todo/${OPEN}`, request);
    expect(status).toBe(200);
    expect(body).toEqual({ ...expected, updatedAt: rowOf(3).updatedAt });
    for (const [column, value] of Object.entries(expected)) {
      expect(rowOf(3)[column]).toBe(
        Array.isArray(value) ? JSON.stringify(value) : value,
      );
    }
  });

  it("値の無いフィールドには、0 または空の配列から適用する", async () => {
    expect(
      await put(
        `Todo/${OWNED}`,
        {
          score: { __op: "Increment", amount: 2 },
          tags: { __op: "AddUnique", objects: ["y", "y"] },
        },
        master,
      ),
    ).toMatchObject({ status: 200, body: { score: 2, tags: ["y"] } });
  });

  it("無いカラムの Delete では、カラムを追加しない", async () => {
    const { status, body } = await put(`Todo/${OPEN}`, {
      missing: { __op: "Delete" },
    });
    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["updatedAt"]);
    expect(rowOf(1)).not.toHaveProperty("missing");
  });

  it.each([
    ["required の Delete", 142, { title: { __op: "Delete" } }],
    ["max の超過", 142, { score: { __op: "Increment", amount: 10 } }],
    ["string の Increment", 111, { title: { __op: "Increment", amount: 1 } }],
    ["number の Add", 111, { score: { __op: "Add", objects: [1] } }],
    ["amount の型", 111, { score: { __op: "Increment", amount: "1" } }],
    ["入れ子", 111, { extra: { a: { __op: "Increment", amount: 1 } } }],
    ["AddRelation", 119, { likes: { __op: "AddRelation", objects: [] } }],
    ["Batch", 119, { likes: { __op: "Batch", ops: [] } }],
    ["objectId", 105, { objectId: { __op: "Delete" } }],
    ["createdAt", 105, { createdAt: { __op: "Delete" } }],
    ["updatedAt", 105, { updatedAt: { __op: "Increment", amount: 1 } }],
    ["ACL", 105, { ACL: { __op: "Delete" } }],
    ["_ 始まり", 105, { _users_read: { __op: "Add", objects: [BOB] } }],
  ])("%s は %i で、他のフィールドも書かない", async (_, code, body) => {
    expect(
      await put(`Todo/${OPEN}`, { ...body, valid: 1 }, master),
    ).toMatchObject({ status: 400, body: { code } });
    expectNothingWritten();
  });
});

describe("ACL", () => {
  it("更新権限が無ければ、匿名でも他のユーザーでも 101", async () => {
    // ログイン済みの更新では所属を解決するため、グループの無いキャッシュを用意する
    await ingestSheet(
      fakeClient({ _Groups: sheet([["objectId"]]) }).client,
      db,
      "_Groups",
      { ttlSeconds: 1800 },
    );
    for (const headers of [{}, await login(BOB)]) {
      expect(
        await put(`Todo/${OWNED}`, { title: "new" }, headers),
      ).toMatchObject(NOT_FOUND);
    }
    expectNothingWritten();

    expect(
      await put(`Todo/${OWNED}`, { title: "new" }, await login(ALICE)),
    ).toMatchObject({ status: 200 });
    expect(rowOf(4).title).toBe("new");
  });

  it("マスターキーは ACL をバイパスする", async () => {
    expect(await put(`Todo/${OWNED}`, { title: "new" }, master)).toMatchObject({
      status: 200,
    });
    expect(rowOf(4).title).toBe("new");
  });

  it("送られた ACL で、すべての ACL カラムを置き換える", async () => {
    fake.cells("Todo")[2] = COLUMNS.map((column) => {
      if (/^_(users|groups)_/.test(column)) return '["old0000001"]';
      return rowOf(3)[column] ?? "";
    });

    const { status, body } = await put(`Todo/${OPEN}`, {
      ACL: { [ALICE]: { read: true, write: true } },
    });

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["updatedAt"]);
    expect(rowOf(3)).toMatchObject({
      title: "a",
      _public_read: false,
      _public_update: false,
      _public_delete: false,
      _users_read: `["${ALICE}"]`,
      _users_update: `["${ALICE}"]`,
      _users_delete: `["${ALICE}"]`,
      _groups_read: "[]",
      _groups_update: "[]",
      _groups_delete: "[]",
    });
    expect(rowOf(1)).not.toHaveProperty("ACL");
  });

  it("外した更新権限は、次の更新から効かなくなる", async () => {
    expect(await put(`Todo/${OPEN}`, { ACL: {} })).toMatchObject({
      status: 200,
    });

    expect(await put(`Todo/${OPEN}`, { title: "new" })).toMatchObject(
      NOT_FOUND,
    );
    expect(rowOf(3).title).toBe("a");
  });

  it("ACL が null なら変更しない", async () => {
    expect(await put(`Todo/${OPEN}`, { ACL: null })).toMatchObject({
      status: 200,
    });
    expect(rowOf(3)).toMatchObject({
      _public_read: true,
      _public_update: true,
    });
  });
});

describe("拒否", () => {
  it.each([
    ["max", 142, { score: 11 }],
    ["required", 142, { title: null }],
    ["unique", 142, { title: "b" }],
    ["型", 111, { title: 1 }],
    ["ACL の形式", 142, { ACL: { bad: { read: true } } }],
    ["異なる objectId", 105, { objectId: OWNED }],
    ["文字列でない objectId", 105, { objectId: null }],
    ["配列の本文", 111, []],
    ["壊れた JSON", 142, "{"],
  ])("%s の誤りは %i", async (_, code, body) => {
    expect(await put(`Todo/${OPEN}`, body)).toMatchObject({
      status: 400,
      body: { code },
    });
    expectNothingWritten();
  });

  it.each([...ACL_COLUMNS, "_password_hash"])(
    "予約キー %s は、マスターキーでも 105",
    async (key) => {
      for (const headers of [{}, master]) {
        expect(
          await put(`Todo/${OPEN}`, { [key]: true }, headers),
        ).toMatchObject({ status: 400, body: { code: 105 } });
      }
      expectNothingWritten();
    },
  );

  it.each(["missing001", "short"])(
    "存在しない、または形式の誤った objectId %s は 101",
    async (objectId) => {
      expect(
        await put(`Todo/${objectId}`, { title: "new" }, master),
      ).toMatchObject(NOT_FOUND);
      expectNothingWritten();
    },
  );

  it("キャッシュに残っていても、シートで空欄の行は 101", async () => {
    fake.cells("Todo")[2]?.fill("");

    expect(await put(`Todo/${OPEN}`, { title: "new" })).toMatchObject(
      NOT_FOUND,
    );
    expectNothingWritten();
  });

  it.each(["_Users", "_Groups", "_Files", "_Other", "_", "a-b"])(
    "クラス名 %s は 103",
    async (className) => {
      expect(
        await put(`${className}/${OPEN}`, { title: "new" }, master),
      ).toMatchObject({ status: 400, body: { code: 103 } });
    },
  );

  it("JSON 以外の Content-Type は 415", async () => {
    expect(
      await put(
        `Todo/${OPEN}`,
        { title: "new" },
        { "Content-Type": "text/plain" },
      ),
    ).toMatchObject({ status: 415, body: { code: 142 } });
    expectNothingWritten();
  });

  it("App ID が無ければ 403", async () => {
    expect(
      await put(
        `Todo/${OPEN}`,
        { title: "new" },
        { "X-Parse-Application-Id": "" },
      ),
    ).toMatchObject({ status: 403, body: { code: 119 } });
  });

  it("無効なセッションは、行が無くても 209", async () => {
    for (const objectId of [OPEN, "missing001"]) {
      expect(
        await put(
          `Todo/${objectId}`,
          { title: "new" },
          { "X-Parse-Session-Token": "bad" },
        ),
      ).toMatchObject({ status: 400, body: { code: 209 } });
    }
    expectNothingWritten();
  });
});

it("OpenAPI に本文と応答を載せる", () => {
  const doc = api.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "test", version: "0" },
  });
  const operation = doc.paths?.["/classes/{className}/{objectId}"]?.put;

  expect(operation?.requestBody).toMatchObject({ required: true });
  expect(Object.keys(operation?.responses ?? {})).toEqual([
    "200",
    "400",
    "403",
    "404",
    "415",
    "429",
    "500",
  ]);
});
