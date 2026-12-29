import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { groupSeeder } from "../../test/seed-groups.ts";
import { createApp } from "../app.ts";
import { createSession } from "../auth/index.ts";
import { replaceSheetCache } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs, sessions } from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";
import { readSheet } from "../sheets/index.ts";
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

const PUBLIC = "public0001";
const OWNED = "owned00001";
const LAST = "last000001";
const ALICE = "alice00001";
const BOB = "bob0000001";
const TIME = "2026-12-28T00:00:00.000Z";
const COLUMNS = [
  "objectId",
  "createdAt",
  "updatedAt",
  "title",
  "_public_read",
  "_public_delete",
  "_users_delete",
  "_groups_delete",
];
const NOT_FOUND = { status: 404, body: { code: 101 } };
const DELETED = { status: 200, body: {} };

let fake: ReturnType<typeof fakeClient>;

/** シートの現在の内容をキャッシュに取り込む。 */
async function cacheSheet(name: string) {
  await replaceSheetCache(db, await readSheet(fake.client, name), {
    ttlSeconds: 1800,
  });
}

beforeEach(async () => {
  for (const table of [cacheRows, cacheSheets, configs, sessions]) {
    await db.delete(table);
  }
  // 用意していないシートへのアクセスで、実際の API を呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  await setConfig(db, env, "spreadsheet_id", "delete-test");
  fake = fakeClient({
    Todo: sheet([
      [...COLUMNS],
      [],
      [PUBLIC, TIME, TIME, "a", true, true, "", ""],
      // 読み取りは公開、削除は ALICE だけ
      [OWNED, TIME, TIME, "b", true, false, `["${ALICE}"]`, '["editors"]'],
      [LAST, TIME, TIME, "c", true, true, "", ""],
    ]),
    _Groups: sheet([["objectId", "name", "users"]]),
  });
  await cacheSheet("Todo");
  await cacheSheet("_Groups");
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });
});
afterEach(() => {
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

async function del(path: string, headers: Record<string, string> = {}) {
  const res = await app.request(
    `/parse/classes/${path}`,
    {
      method: "DELETE",
      headers: { "X-Parse-Application-Id": APP_ID, ...headers },
    },
    env,
    createExecutionContext(),
  );
  const body: Record<string, unknown> = await res.json();
  return { status: res.status, body };
}

async function login(userObjectId: string) {
  const { token } = await createSession(db, { userObjectId, ttlSeconds: 60 });
  return { "X-Parse-Session-Token": token };
}

const snapshot = (): CellValue[][] => structuredClone(fake.cells("Todo"));

describe("DELETE /classes/:className/:objectId", () => {
  it("行を残したまま全セルを空欄にし、空のオブジェクトを返す", async () => {
    const before = snapshot();

    expect(await del(`Todo/${PUBLIC}`)).toEqual(DELETED);

    const blank = COLUMNS.map(() => "");
    expect(fake.cells("Todo")).toEqual(before.with(2, blank));
  });

  it("削除済みの行への再 DELETE は 101", async () => {
    await del(`Todo/${PUBLIC}`);
    const before = snapshot();

    expect(await del(`Todo/${PUBLIC}`)).toMatchObject(NOT_FOUND);
    expect(await del(`Todo/${PUBLIC}`, master)).toMatchObject(NOT_FOUND);
    expect(fake.cells("Todo")).toEqual(before);
  });

  it("同時の DELETE で成功するのは 1 件だけ", async () => {
    const results = await Promise.all([
      del(`Todo/${PUBLIC}`),
      del(`Todo/${PUBLIC}`),
    ]);

    expect(results.map(({ status }) => status).sort()).toEqual([200, 404]);
    expect(fake.client.clearValues).toHaveBeenCalledTimes(1);
  });

  it("キャッシュに残っていても、シートに無ければ 101", async () => {
    fake.cells("Todo")[2]?.fill("");

    expect(await del(`Todo/${PUBLIC}`)).toMatchObject(NOT_FOUND);
    expect(fake.client.clearValues).not.toHaveBeenCalled();
  });
});

describe("ACL", () => {
  it("削除権限が無ければ、読み取れる行でも存在しない行と同じ応答にする", async () => {
    const before = snapshot();
    const missing = await del("Todo/missing001");

    expect(missing).toMatchObject(NOT_FOUND);
    for (const headers of [{}, await login(BOB)]) {
      expect(await del(`Todo/${OWNED}`, headers)).toEqual(missing);
    }
    expect(fake.cells("Todo")).toEqual(before);
  });

  it("許可されたユーザーは削除できる", async () => {
    expect(await del(`Todo/${OWNED}`, await login(ALICE))).toEqual(DELETED);
    expect(fake.cells("Todo")[3]?.[0]).toBe("");
  });

  it("許可されたグループのメンバーは削除できる", async () => {
    await groupSeeder(db)([{ name: "editors", users: [BOB] }]);

    expect(await del(`Todo/${OWNED}`, await login(BOB))).toEqual(DELETED);
    expect(fake.cells("Todo")[3]?.[0]).toBe("");
  });

  it("マスターキーは ACL をバイパスする", async () => {
    expect(await del(`Todo/${OWNED}`, master)).toEqual(DELETED);
    expect(fake.cells("Todo")[3]?.[0]).toBe("");
  });
});

describe("拒否", () => {
  afterEach(() => {
    expect(fake.client.clearValues).not.toHaveBeenCalled();
  });

  it.each(["missing001", "short", "invalid-id"])(
    "存在しない、または形式の誤った objectId %s は 101",
    async (objectId) => {
      expect(await del(`Todo/${objectId}`, master)).toMatchObject(NOT_FOUND);
    },
  );

  it.each(["_Users", "_Groups", "_Files", "_Other", "_", "a-b"])(
    "クラス名 %s は、マスターキーでも 103",
    async (className) => {
      expect(await del(`${className}/${PUBLIC}`, master)).toMatchObject({
        status: 400,
        body: { code: 103 },
      });
    },
  );

  it("App ID が無ければ 403", async () => {
    expect(
      await del(`Todo/${PUBLIC}`, { "X-Parse-Application-Id": "" }),
    ).toMatchObject({ status: 403, body: { code: 119 } });
  });

  it("無効なセッションは、公開の行でも存在しない行でも 209", async () => {
    for (const objectId of [PUBLIC, "missing001"]) {
      expect(
        await del(`Todo/${objectId}`, { "X-Parse-Session-Token": "invalid" }),
      ).toMatchObject({ status: 400, body: { code: 209 } });
    }
  });
});

it("シートへの書き込みに失敗したら、成功と応答しない", async () => {
  vi.spyOn(console, "error").mockReturnValue();
  fake.client.clearValues.mockRejectedValueOnce(new Error("secret detail"));

  const { status, body } = await del(`Todo/${PUBLIC}`);

  expect(status).toBe(500);
  expect(body.code).toBe(1);
  expect(JSON.stringify(body)).not.toContain("secret detail");
  // 失敗した削除はやり直せる
  expect(await del(`Todo/${PUBLIC}`)).toEqual(DELETED);
});

it("OpenAPI にパラメータと応答を載せる", () => {
  const doc = api.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "test", version: "0" },
  });
  const operation = doc.paths?.["/classes/{className}/{objectId}"]?.delete;

  expect(operation?.parameters).toMatchObject([
    { name: "className", in: "path", required: true },
    { name: "objectId", in: "path", required: true },
  ]);
  expect(operation?.responses?.["200"]).toMatchObject({
    content: {
      "application/json": { schema: { additionalProperties: false } },
    },
  });
  expect(Object.keys(operation?.responses ?? {})).toEqual([
    "200",
    "400",
    "403",
    "404",
    "429",
    "500",
  ]);
});
