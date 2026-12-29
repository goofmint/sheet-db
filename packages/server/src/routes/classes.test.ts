import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { groupSeeder } from "../../test/seed-groups.ts";
import { createApp } from "../app.ts";
import { createSession } from "../auth/index.ts";
import { getCachedSheet, replaceSheetCache } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs, sessions } from "../db/schema.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";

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
const seedGroups = groupSeeder(db);
const api = createParseApi();
const app = createApp({ parseApi: api });

const PUBLIC = "public0001";
const PRIVATE = "private001";
const ALICE = "alice00001";
const BOB = "bob0000001";
const ROLE = "role000001";
const TIME = "2026-12-28T00:00:00.000Z";
const NOT_FOUND = { status: 404, body: { code: 101 } };
const master = { "X-Parse-Master-Key": MASTER_KEY };

type Rows = Record<string, Record<string, unknown>>;

async function seed(sheetName: string, rows: Rows, ttlSeconds = 1800) {
  const entries = Object.entries(rows);
  await replaceSheetCache(
    db,
    {
      sheetName,
      columns: [],
      metadata: {},
      rows: entries.map(([objectId, values], i) => ({
        rowNumber: i + 3,
        objectId,
        values: { objectId, createdAt: TIME, updatedAt: TIME, ...values },
        errors: [],
      })),
      skipped: [],
      rowCount: entries.length + 2,
    },
    { ttlSeconds },
  );
}

async function get(
  path: string,
  headers: Record<string, string> = {},
  ctx = createExecutionContext(),
) {
  const res = await app.request(
    `/parse/classes/${path}`,
    { headers: { "X-Parse-Application-Id": APP_ID, ...headers } },
    env,
    ctx,
  );
  const body: Record<string, unknown> = await res.json();
  return { status: res.status, body };
}

async function login(userObjectId: string) {
  const { token } = await createSession(db, { userObjectId, ttlSeconds: 60 });
  return { "X-Parse-Session-Token": token };
}

beforeEach(async () => {
  for (const table of [cacheRows, cacheSheets, configs, sessions]) {
    await db.delete(table);
  }
  // 用意していないシートへのアクセスで、実際の API を呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  await seed("Todo", {
    [PUBLIC]: {
      title: "a",
      done: false,
      owner: { __type: "Pointer", className: "_User", objectId: ALICE },
      _secret: "hidden",
      _public_read: true,
      _users_update: [ALICE],
      _users_delete: [ALICE],
    },
    [PRIVATE]: { title: "b", _users_read: [ALICE] },
  });
  await seedGroups([]);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /classes/:className/:objectId", () => {
  it("ACL を付け、予約カラムを除いて返す", async () => {
    expect(await get(`Todo/${PUBLIC}`)).toEqual({
      status: 200,
      body: {
        objectId: PUBLIC,
        createdAt: TIME,
        updatedAt: TIME,
        title: "a",
        done: false,
        owner: { __type: "Pointer", className: "_User", objectId: ALICE },
        ACL: { "*": { read: true }, [ALICE]: { write: true } },
      },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["missing001", "short", "invalid-id"])(
    "存在しない、または形式の誤った objectId %s は 101",
    async (objectId) => {
      expect(await get(`Todo/${objectId}`)).toMatchObject(NOT_FOUND);
    },
  );

  it("他のクラスの行は返さない", async () => {
    await seed("Other", {});

    expect(await get(`Other/${PUBLIC}`)).toMatchObject(NOT_FOUND);
  });

  it.each(["_Users", "_Groups", "_Files", "_Other", "1abc", "a-b"])(
    "使えないクラス名 %s は 103",
    async (className) => {
      expect(await get(`${className}/${PUBLIC}`, master)).toMatchObject({
        status: 400,
        body: { code: 103 },
      });
    },
  );

  it("App ID が無ければ 403", async () => {
    expect(
      await get(`Todo/${PUBLIC}`, { "X-Parse-Application-Id": "" }),
    ).toMatchObject({ status: 403, body: { code: 119 } });
  });
});

describe("ACL", () => {
  it("権限が無ければ、存在しない行と同じ応答にする", async () => {
    const denied = await get(`Todo/${PRIVATE}`);

    expect(denied).toMatchObject(NOT_FOUND);
    expect(denied).toEqual(await get("Todo/missing001"));
    expect(await get(`Todo/${PRIVATE}`, await login(BOB))).toEqual(denied);
  });

  it("許可されたユーザーとマスターキーには返す", async () => {
    for (const headers of [await login(ALICE), master]) {
      expect(await get(`Todo/${PRIVATE}`, headers)).toMatchObject({
        status: 200,
        body: { title: "b", ACL: { [ALICE]: { read: true } } },
      });
    }
  });

  it("許可されたグループのメンバーには返す", async () => {
    await seedGroups([{ name: "editors", users: [BOB] }]);
    await seed("Todo", {
      [PRIVATE]: { title: "b", _groups_read: ["editors"] },
    });

    expect(await get(`Todo/${PRIVATE}`, await login(BOB))).toMatchObject({
      status: 200,
      body: { title: "b", ACL: { "role:editors": { read: true } } },
    });
    expect(await get(`Todo/${PRIVATE}`, await login(ALICE))).toMatchObject(
      NOT_FOUND,
    );
  });

  it("無効なセッションは、公開の行でも存在しない行でも 209", async () => {
    const headers = { "X-Parse-Session-Token": "invalid" };

    for (const objectId of [PUBLIC, "missing001"]) {
      expect(await get(`Todo/${objectId}`, headers)).toMatchObject({
        status: 400,
        body: { code: 209 },
      });
    }
  });
});

describe("クエリパラメータ", () => {
  const ALWAYS = ["ACL", "createdAt", "objectId", "updatedAt"];

  it.each([
    ["keys=title", ["title"]],
    ["keys=title,%20owner.name,_secret", ["owner", "title"]],
    ["excludeKeys=title,done", ["owner"]],
    ["keys=title,done&excludeKeys=done", ["title"]],
    ["keys=&excludeKeys=", ["done", "owner", "title"]],
  ])("%s", async (query, fields) => {
    const { status, body } = await get(`Todo/${PUBLIC}?${query}`);

    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual([...ALWAYS, ...fields].sort());
  });

  it("include で Pointer を展開し、keys は最上位にだけ適用する", async () => {
    await seed("_Users", {
      [ALICE]: {
        username: "alice",
        authData: { auth0: { id: "sub" } },
        _public_read: true,
      },
    });

    const { status, body } = await get(
      `Todo/${PUBLIC}?include=owner,title&keys=owner`,
    );

    expect(status).toBe(200);
    expect(body).not.toHaveProperty("title");
    expect(body.owner).toEqual({
      __type: "Object",
      className: "_User",
      objectId: ALICE,
      createdAt: TIME,
      updatedAt: TIME,
      username: "alice",
      ACL: { "*": { read: true } },
    });
  });

  it("include が深すぎれば 102", async () => {
    expect(await get(`Todo/${PUBLIC}?include=a.b.c.d`)).toMatchObject({
      status: 400,
      body: { code: 102 },
    });
  });

  it("同じパラメータの重複は 111", async () => {
    expect(await get(`Todo/${PUBLIC}?keys=a&keys=b`)).toMatchObject({
      status: 400,
      body: { code: 111 },
    });
  });
});

describe("組み込みクラス", () => {
  beforeEach(async () => {
    await seed("_Users", {
      [ALICE]: {
        username: "alice",
        _password_hash: "hash",
        authData: { auth0: { id: "sub" } },
        _public_read: true,
      },
    });
    await seed("_Groups", { [ROLE]: { name: "admin", _public_read: true } });
  });

  it("_User の authData は本人とマスターキーにだけ返す", async () => {
    for (const headers of [{}, await login(BOB)]) {
      const { status, body } = await get(`_User/${ALICE}`, headers);
      expect(status).toBe(200);
      expect(body.username).toBe("alice");
      expect(body).not.toHaveProperty("authData");
    }
    for (const headers of [await login(ALICE), master]) {
      const { body } = await get(`_User/${ALICE}`, headers);
      expect(body.authData).toEqual({ auth0: { id: "sub" } });
      expect(body).not.toHaveProperty("_password_hash");
    }
  });

  it("_Role は _Groups から返す", async () => {
    expect(await get(`_Role/${ROLE}`)).toMatchObject({
      status: 200,
      body: { objectId: ROLE, name: "admin" },
    });
  });
});

describe("Sheets からの取得", () => {
  const SPREADSHEET_ID = "spreadsheet";

  async function connect(cells: unknown[][]) {
    await setConfig(db, env, "spreadsheet_id", SPREADSHEET_ID);
    await setConfig(db, env, "google_refresh_token", crypto.randomUUID());
    vi.mocked(fetch).mockImplementation((input) => {
      const url = new Request(input).url;
      if (url.startsWith("https://oauth2.googleapis.com/")) {
        return Promise.resolve(
          Response.json({ access_token: "token", expires_in: 3600 }),
        );
      }
      expect(url).toContain(`/${SPREADSHEET_ID}/values/`);
      return Promise.resolve(Response.json({ values: cells }));
    });
  }
  const grid = (title: string) => [
    ["objectId", "title", "_public_read"],
    [],
    [PUBLIC, title, true],
  ];

  it("キャッシュが無ければ読み込んでから返す", async () => {
    await connect(grid("sheet"));

    expect(await get(`Fresh/${PUBLIC}`)).toMatchObject({
      status: 200,
      body: { title: "sheet" },
    });
  });

  it("期限切れなら古い内容を返し、応答後に再取得する", async () => {
    await connect(grid("new"));
    await seed("Todo", { [PUBLIC]: { title: "old", _public_read: true } }, 0);
    const ctx = createExecutionContext();

    expect((await get(`Todo/${PUBLIC}`, {}, ctx)).body.title).toBe("old");
    await waitOnExecutionContext(ctx);

    expect(await getCachedSheet(db, "Todo")).toMatchObject({
      refreshStartedAt: null,
    });
    expect((await get(`Todo/${PUBLIC}`)).body.title).toBe("new");
  });

  it("接続先が未設定なら、内容を伏せて内部エラーにする", async () => {
    const log = vi.spyOn(console, "error").mockReturnValue();

    const { status, body } = await get(`Fresh/${PUBLIC}`);

    expect(status).toBe(500);
    expect(body.code).toBe(1);
    expect(JSON.stringify(body)).not.toContain("spreadsheet_id");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("spreadsheet_id"));
  });
});

it("OpenAPI にパラメータとエラーを載せる", () => {
  const doc = api.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "test", version: "0" },
  });
  const operation = doc.paths?.["/classes/{className}/{objectId}"]?.get;

  expect(operation?.parameters).toMatchObject([
    { name: "className", in: "path", required: true },
    { name: "objectId", in: "path", required: true },
    { name: "keys", in: "query", required: false, schema: { type: "string" } },
    { name: "excludeKeys", in: "query", required: false },
    { name: "include", in: "query", required: false },
  ]);
  expect(Object.keys(operation?.responses ?? {})).toEqual([
    "200",
    "400",
    "403",
    "404",
    "429",
    "500",
  ]);
});
