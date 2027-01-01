import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { ACL_COLUMNS, RESERVED_COLUMNS } from "@sheetdb/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { createApp } from "../app.ts";
import { createSession } from "../auth/index.ts";
import { dropSheetCache, ingestSheet } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs, sessions } from "../db/schema.ts";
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

const EXISTING = "existing01";
const CUSTOM = "custom0001";
const ALICE = "alice00001";
const COLUMNS = [...RESERVED_COLUMNS, "title", "score"];

let fake: ReturnType<typeof fakeClient>;

beforeEach(async () => {
  for (const table of [configs, sessions]) await db.delete(table);
  await setConfig(db, env, "spreadsheet_id", "create-test");
  fake = fakeClient({
    Todo: sheet([
      [...COLUMNS],
      [
        ...RESERVED_COLUMNS.map(() => ""),
        '{"type":"string","required":true,"unique":true}',
        '{"type":"number","max":10,"default":5}',
      ],
      [EXISTING, ...RESERVED_COLUMNS.slice(1).map(() => ""), "used", 1],
    ]),
  });
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
    afterWrite: () => Promise.resolve(),
  });
});
afterEach(() => {
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

async function send(
  path: string,
  init: RequestInit,
  target: ReturnType<typeof createApp> = app,
) {
  const res = await target.request(path, init, env, createExecutionContext());
  const body: Record<string, unknown> = await res.json();
  return { status: res.status, body, location: res.headers.get("location") };
}

const post = (
  className: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  send(`/parse/classes/${className}`, {
    method: "POST",
    headers: {
      "X-Parse-Application-Id": APP_ID,
      "Content-Type": "application/json",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** シートの指定行（1 始まり）を、カラム名をキーにして返す。 */
function rowOf(name: string, rowNumber: number): Record<string, CellValue> {
  const cells = fake.cells(name);
  return Object.fromEntries(
    (cells[0] ?? []).map((column, i) => [
      String(column),
      cells[rowNumber - 1]?.[i] ?? "",
    ]),
  );
}

function expectNothingWritten() {
  expect(fake.client.addSheet).not.toHaveBeenCalled();
  expect(fake.client.updateValues).not.toHaveBeenCalled();
}

describe("POST /classes/:className", () => {
  it("行を書き、201 で objectId と createdAt だけを返す", async () => {
    const { status, body, location } = await post("Todo", { title: "a" });

    expect(status).toBe(201);
    const row = rowOf("Todo", 4);
    expect(body).toEqual({ objectId: row.objectId, createdAt: row.createdAt });
    expect(body.objectId).toMatch(/^[A-Za-z0-9]{10}$/);
    expect(location).toBe(`/parse/classes/Todo/${String(body.objectId)}`);
    expect(row).toMatchObject({
      title: "a",
      score: 5,
      updatedAt: row.createdAt,
    });
  });

  it("Location に、設定されたベースパスを使う", async () => {
    const custom = createApp({ parseBasePath: "/api/v1" });

    const { body, location } = await send(
      "/api/v1/classes/Todo",
      {
        method: "POST",
        // SDK が本文に認証情報を含める形式
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ _ApplicationId: APP_ID, title: "a" }),
      },
      custom,
    );

    expect(location).toBe(`/api/v1/classes/Todo/${String(body.objectId)}`);
  });

  it("createdAt と updatedAt は無視する", async () => {
    const old = "2000-01-01T00:00:00.000Z";

    const { status, body } = await post("Todo", {
      title: "a",
      createdAt: old,
      updatedAt: old,
    });

    expect(status).toBe(201);
    expect(body.createdAt).not.toBe(old);
    expect(rowOf("Todo", 4).updatedAt).toBe(body.createdAt);
  });

  it("作成直後の行を、キャッシュから取得できる", async () => {
    setSheetWriterDependencies({
      createClient: () => Promise.resolve(fake.client),
    });
    await ingestSheet(fake.client, db, "Todo", { ttlSeconds: 1800 });

    const { location } = await post("Todo", { title: "a" });

    expect(
      await send(String(location), {
        headers: { "X-Parse-Application-Id": APP_ID },
      }),
    ).toMatchObject({ status: 200, body: { title: "a", score: 5 } });
    await dropSheetCache(db, "Todo");
  });

  it("有効なセッションでも作成できる", async () => {
    const { token } = await createSession(db, {
      userObjectId: ALICE,
      ttlSeconds: 60,
    });

    expect(
      await post("Todo", { title: "a" }, { "X-Parse-Session-Token": token }),
    ).toMatchObject({ status: 201 });
  });
});

describe("原子操作", () => {
  it("値が無いものとして適用し、足りないカラムも追加する", async () => {
    const { status, body } = await post("Todo", {
      title: "a",
      score: { __op: "Increment", amount: 2.5 },
      tags: { __op: "Add", objects: ["x", "x"] },
      missing: { __op: "Delete" },
    });

    expect(status).toBe(201);
    expect(Object.keys(body).sort()).toEqual(["createdAt", "objectId"]);
    // 既定値の 5 には足さない
    expect(rowOf("Todo", 4)).toMatchObject({ score: 2.5, tags: '["x","x"]' });
    expect(rowOf("Todo", 2).tags).toBe('{"type":"array"}');
    expect(rowOf("Todo", 1)).not.toHaveProperty("missing");
  });

  it("シートが無ければ、適用後の値の型でカラムを作る", async () => {
    expect(
      await post("Fresh", {
        count: { __op: "Increment", amount: 1 },
        tags: { __op: "Add", objects: ["x"] },
        missing: { __op: "Delete" },
      }),
    ).toMatchObject({ status: 201 });

    expect(rowOf("Fresh", 2)).toMatchObject({
      count: '{"type":"number"}',
      tags: '{"type":"array"}',
    });
    expect(rowOf("Fresh", 3)).toMatchObject({ count: 1, tags: '["x"]' });
    expect(rowOf("Fresh", 1)).not.toHaveProperty("missing");
  });

  it.each([
    ["入れ子", 111, { extra: { a: { __op: "Increment", amount: 1 } } }],
    [
      "objects の中の操作",
      111,
      { tags: { __op: "Add", objects: [{ __op: "Delete" }] } },
    ],
    ["string の Increment", 111, { title: { __op: "Increment", amount: 1 } }],
    ["required の Delete", 142, { title: { __op: "Delete" } }],
    ["AddRelation", 119, { likes: { __op: "AddRelation", objects: [] } }],
    ["ACL", 105, { ACL: { __op: "Delete" } }],
    ["objectId", 105, { objectId: { __op: "Delete" } }],
    ["createdAt", 105, { createdAt: { __op: "Delete" } }],
    ["updatedAt", 105, { updatedAt: { __op: "Delete" } }],
  ])("%s は %i で、シートも行も書かない", async (_, code, fields) => {
    const body = { title: "a", ...fields };
    expect(await post("Todo", body, master)).toMatchObject({
      status: 400,
      body: { code },
    });
    if (code !== 142 && !("title" in fields)) {
      expect(await post("Fresh", body, master)).toMatchObject({
        status: 400,
        body: { code },
      });
    }
    expectNothingWritten();
  });
});

describe("ACL", () => {
  it("省略時と null では、既定の公開 ACL を書く", async () => {
    await post("Todo", { title: "a" });
    await post("Todo", { title: "b", ACL: null });

    for (const rowNumber of [4, 5]) {
      expect(rowOf("Todo", rowNumber)).toMatchObject({
        _public_read: true,
        _public_update: true,
        _public_delete: true,
        _users_read: "[]",
      });
    }
    expect(fake.cells("Todo")[0]).not.toContain("ACL");
  });

  it("設定 default_acl を使う", async () => {
    await setConfig(db, env, "default_acl", { "*": { read: true } });

    await post("Todo", { title: "a" });

    expect(rowOf("Todo", 4)).toMatchObject({
      _public_read: true,
      _public_update: false,
    });
  });

  it("送られた ACL だけを書く", async () => {
    await post("Todo", {
      title: "a",
      ACL: { [ALICE]: { read: true, write: true } },
    });

    expect(rowOf("Todo", 4)).toMatchObject({
      _public_read: false,
      _public_update: false,
      _users_read: `["${ALICE}"]`,
      _users_delete: `["${ALICE}"]`,
    });
  });
});

describe("objectId の指定", () => {
  it("マスターキーがあれば使う", async () => {
    const result = await post("Todo", { title: "a", objectId: CUSTOM }, master);

    expect(result).toMatchObject({
      status: 201,
      body: { objectId: CUSTOM },
      location: `/parse/classes/Todo/${CUSTOM}`,
    });
    expect(rowOf("Todo", 4).objectId).toBe(CUSTOM);
  });

  it.each([
    [105, CUSTOM, {}],
    [142, "short", master],
    [111, 1, master],
    [142, EXISTING, master],
  ])("%i: %s", async (code, objectId, headers) => {
    expect(await post("Todo", { title: "a", objectId }, headers)).toMatchObject(
      { status: 400, body: { code } },
    );
    expectNothingWritten();
  });
});

describe("シートの作成", () => {
  it("無いクラスなら、カラムの追加が禁止でもフィールドごと作る", async () => {
    await setConfig(db, env, "allow_add_column_via_api", false);

    const { status, body } = await post("Fresh", { name: "a", count: 1 });

    expect(status).toBe(201);
    expect(fake.cells("Fresh")[0]).toEqual([
      ...RESERVED_COLUMNS,
      "name",
      "count",
    ]);
    expect(rowOf("Fresh", 2)).toMatchObject({ count: '{"type":"number"}' });
    expect(rowOf("Fresh", 3)).toMatchObject({
      objectId: body.objectId,
      name: "a",
      count: 1,
      _public_read: true,
    });
  });

  it("同時に作成しても、シートは 1 つで行を失わない", async () => {
    const results = await Promise.all([
      post("Fresh", { name: "a" }),
      post("Fresh", { name: "b" }),
    ]);

    expect(results.map(({ status }) => status)).toEqual([201, 201]);
    expect(fake.client.addSheet).toHaveBeenCalledTimes(1);
    expect([rowOf("Fresh", 3).name, rowOf("Fresh", 4).name].sort()).toEqual([
      "a",
      "b",
    ]);
  });

  it("見出しの書き込みに失敗しても、再試行で完成する", async () => {
    await setConfig(db, env, "allow_add_column_via_api", false);
    vi.spyOn(console, "error").mockReturnValue();
    fake.client.updateValues.mockRejectedValueOnce(new Error("failed"));

    expect(await post("Fresh", { name: "a" })).toMatchObject({ status: 500 });
    expect(fake.cells("Fresh")).toEqual([]);

    expect(await post("Fresh", { name: "a" })).toMatchObject({ status: 201 });
    expect(fake.cells("Fresh")[0]).toEqual([...RESERVED_COLUMNS, "name"]);
    expect(rowOf("Fresh", 3).name).toBe("a");
  });

  it("設定で禁止されていれば 141", async () => {
    await setConfig(db, env, "allow_create_sheet_via_api", false);

    expect(await post("Fresh", { name: "a" })).toMatchObject({
      status: 400,
      body: { code: 141 },
    });
    expectNothingWritten();
  });

  it.each([true, false])(
    "表記だけが違うシートがあれば、作成の許可が %s でも 103",
    async (allowed) => {
      await setConfig(db, env, "allow_create_sheet_via_api", allowed);
      const before = structuredClone(fake.cells("Todo"));

      expect(await post("todo", { title: "a" })).toMatchObject({
        status: 400,
        body: { code: 103 },
      });
      expectNothingWritten();
      expect(fake.cells("Todo")).toEqual(before);
    },
  );

  it.each([
    ["PUT", { score: 2 }],
    ["DELETE", undefined],
  ])(
    "表記だけが違うクラスのキャッシュが残っていても、%s は 101",
    async (method, body) => {
      const before = structuredClone(fake.cells("Todo"));
      const source = {
        getSheetValues: () => fake.client.getSheetValues("Todo"),
      };
      await ingestSheet(source, db, "todo", { ttlSeconds: 1800 });

      expect(
        await send(`/parse/classes/todo/${EXISTING}`, {
          method,
          headers: {
            "X-Parse-Application-Id": APP_ID,
            "Content-Type": "application/json",
            ...master,
          },
          ...(body && { body: JSON.stringify(body) }),
        }),
      ).toMatchObject({ status: 404, body: { code: 101 } });
      expect(fake.cells("Todo")).toEqual(before);
      await dropSheetCache(db, "todo");
    },
  );

  it.each([
    [105, { "bad-name": 1 }],
    [111, { at: { __type: "Date", iso: 1 } }],
    [119, { a: { __op: "AddRelation", objects: [] } }],
  ])("書けない値なら %i とし、シートも作らない", async (code, body) => {
    expect(await post("Fresh", body)).toMatchObject({ body: { code } });
    expectNothingWritten();
  });
});

describe("拒否", () => {
  it.each([
    ["required", 142, {}],
    ["max", 142, { title: "a", score: 11 }],
    ["unique", 142, { title: "used" }],
    ["型", 111, { title: 1 }],
    ["ACL の形式", 142, { title: "a", ACL: { bad: { read: true } } }],
    ["使えないキー", 105, { title: "a", "bad-name": 1 }],
    ["配列の本文", 111, []],
    ["null の本文", 111, null],
    ["壊れた JSON", 142, "{"],
  ])("%s の誤りは %i", async (_, code, body) => {
    expect(await post("Todo", body)).toMatchObject({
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
          await post("Todo", { title: "a", [key]: true }, headers),
        ).toMatchObject({ status: 400, body: { code: 105 } });
      }
      expectNothingWritten();
    },
  );

  it("カラムの追加が禁止されていれば 119", async () => {
    await setConfig(db, env, "allow_add_column_via_api", false);

    expect(await post("Todo", { title: "a", extra: 1 })).toMatchObject({
      status: 400,
      body: { code: 119 },
    });
    expectNothingWritten();
  });

  it.each(["_Users", "_Groups", "_Files", "_Other", "_", "a-b"])(
    "クラス名 %s は 103",
    async (className) => {
      expect(await post(className, { title: "a" }, master)).toMatchObject({
        status: 400,
        body: { code: 103 },
      });
    },
  );

  it("JSON 以外の Content-Type を、空のオブジェクトとして保存しない", async () => {
    for (const type of ["text/plain", ""]) {
      expect(
        await post("Fresh", { name: "a" }, { "Content-Type": type }),
      ).toMatchObject({ status: 415, body: { code: 142 } });
    }
    expectNothingWritten();
  });

  it("App ID が無ければ 403", async () => {
    expect(
      await post("Todo", { title: "a" }, { "X-Parse-Application-Id": "" }),
    ).toMatchObject({ status: 403, body: { code: 119 } });
  });

  it("無効なセッションは 209", async () => {
    expect(
      await post("Todo", { title: "a" }, { "X-Parse-Session-Token": "bad" }),
    ).toMatchObject({ status: 400, body: { code: 209 } });
    expectNothingWritten();
  });

  it("接続先が未設定なら、内容を伏せて内部エラーにする", async () => {
    await db.delete(configs);
    vi.spyOn(console, "error").mockReturnValue();

    const { status, body } = await post("Todo", { title: "a" });

    expect(status).toBe(500);
    expect(body.code).toBe(1);
    expect(JSON.stringify(body)).not.toContain("spreadsheet_id");
  });
});

it("OpenAPI に本文と応答を載せる", () => {
  const doc = api.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "test", version: "0" },
  });
  const operation = doc.paths?.["/classes/{className}"]?.post;

  expect(operation?.requestBody).toMatchObject({ required: true });
  expect(operation?.responses?.["201"]).toHaveProperty("headers.Location");
  expect(Object.keys(operation?.responses ?? {})).toEqual([
    "201",
    "400",
    "403",
    "415",
    "500",
  ]);
});
