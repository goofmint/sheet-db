import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { groupSeeder } from "../../test/seed-groups.ts";
import { createApp } from "../app.ts";
import { createSession } from "../auth/index.ts";
import { replaceSheetCache } from "../cache/index.ts";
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

const ALICE = "alice00001";
const BOB = "bob0000001";
const TIME = "2026-12-28T00:00:00.000Z";
const master = { "X-Parse-Master-Key": MASTER_KEY };
const pointer = (className: string, objectId: string) => ({
  __type: "Pointer",
  className,
  objectId,
});
const geo = (latitude: number, longitude: number) => ({
  __type: "GeoPoint",
  latitude,
  longitude,
});

type Rows = Record<string, Record<string, unknown>>;
type Params = Record<string, unknown>;

async function seed(sheetName: string, rows: Rows) {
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
    { ttlSeconds: 1800 },
  );
}

async function request(path: string, init: RequestInit) {
  const res = await app.request(
    `/parse/classes/${path}`,
    init,
    env,
    createExecutionContext(),
  );
  const body: { results?: Record<string, unknown>[]; count?: number } =
    await res.json();
  return { status: res.status, body };
}

function find(
  className: string,
  params: Params = {},
  headers: Record<string, string> = {},
) {
  const query = new URLSearchParams(
    Object.entries(params).map(([name, value]) => [
      name,
      typeof value === "string" ? value : JSON.stringify(value),
    ]),
  );
  return request(`${className}?${query.toString()}`, {
    headers: { "X-Parse-Application-Id": APP_ID, ...headers },
  });
}

/** 成功した検索の結果を、objectId の一覧と件数にまとめる。 */
async function idsOf(...args: Parameters<typeof find>) {
  const { status, body } = await find(...args);
  expect(status).toBe(200);
  const { results = [], ...rest } = body;
  return { ids: results.map(({ objectId }) => objectId), ...rest };
}

async function login(userObjectId: string) {
  const { token } = await createSession(db, { userObjectId, ttlSeconds: 60 });
  return { "X-Parse-Session-Token": token };
}

const [T1, T2, T3, T4] = [
  "todo000001",
  "todo000002",
  "todo000003",
  "todo000004",
];

beforeEach(async () => {
  for (const table of [cacheRows, cacheSheets, configs, sessions]) {
    await db.delete(table);
  }
  // 用意していないシートへのアクセスで、実際の API を呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  await seed("Todo", {
    [T1]: {
      title: "apple",
      score: 3,
      at: geo(0, 3),
      owner: pointer("_User", ALICE),
      _secret: "hidden",
      _public_read: true,
    },
    [T2]: { title: "avocado", score: 1, at: geo(0, 1), _public_read: true },
    [T3]: { title: "banana", score: 2, at: geo(0, 2), _public_read: true },
    [T4]: { title: "apricot", score: 4, at: geo(0, 4), _public_read: true },
  });
  await seedGroups([]);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /classes/:className", () => {
  it("ACL を付け、予約カラムを除いて行番号順に返す", async () => {
    const { status, body } = await find("Todo");

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["results"]);
    expect(body.results).toHaveLength(4);
    expect(body.results?.[0]).toEqual({
      objectId: T1,
      createdAt: TIME,
      updatedAt: TIME,
      title: "apple",
      score: 3,
      at: geo(0, 3),
      owner: pointer("_User", ALICE),
      ACL: { "*": { read: true } },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each<[Params, string[], number?]>([
    [{ where: { score: { $gte: 3 } } }, [T1, T4]],
    [{ order: "-score" }, [T4, T1, T3, T2]],
    [{ order: "score", limit: 2, skip: 1, count: 1 }, [T3, T1], 4],
    [{ where: { score: { $lt: 3 } }, limit: 1, count: 1 }, [T2], 2],
    [{ limit: 0 }, []],
    [{ limit: 0, count: 1 }, [], 4],
    // $regex は SQL の後に絞り込むため、ページングと件数もその後になる
    [
      {
        where: { title: { $regex: "^a" } },
        order: "score",
        skip: 1,
        limit: 1,
        count: 1,
      },
      [T1],
      3,
    ],
    [{ where: { at: { $nearSphere: geo(0, 0) } } }, [T2, T3, T1, T4]],
    [
      { where: { at: { $nearSphere: geo(0, 0) } }, order: "title" },
      [T1, T4, T2, T3],
    ],
  ])("%j", async (params, ids, count) => {
    expect(await idsOf("Todo", params)).toEqual({
      ids,
      ...(count !== undefined && { count }),
    });
  });

  it("limit を query_limit_max に切り詰める", async () => {
    await setConfig(db, env, "query_limit_max", 2);

    expect((await idsOf("Todo", { limit: 100 })).ids).toEqual([T1, T2]);
  });

  it.each([
    [{ keys: "title,_secret" }, ["title"]],
    [{ excludeKeys: "title,at" }, ["owner", "score"]],
    [{ keys: "title,score", excludeKeys: "score" }, ["title"]],
  ])("%j でフィールドを選ぶ", async (params, fields) => {
    const { body } = await find("Todo", params);

    expect(Object.keys(body.results?.[0] ?? {}).sort()).toEqual(
      ["ACL", "createdAt", "objectId", "updatedAt", ...fields].sort(),
    );
  });

  it("include で Pointer を展開する", async () => {
    await seed("_Users", { [ALICE]: { username: "a", _public_read: true } });

    const { body } = await find("Todo", { include: "owner" });

    expect(body.results?.[0]?.owner).toMatchObject({
      __type: "Object",
      className: "_User",
      username: "a",
    });
  });

  it("本文に _method: GET を持つ POST でも検索できる", async () => {
    const { status, body } = await request("Todo", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({
        _method: "GET",
        _ApplicationId: APP_ID,
        where: { score: { $gt: 1 } },
        order: "score",
        limit: 1,
        count: 1,
      }),
    });

    expect(status).toBe(200);
    expect(body).toMatchObject({ results: [{ objectId: T3 }], count: 3 });
  });
});

describe("エラー", () => {
  it.each(["_Users", "_Groups", "_Files", "_Other", "1abc", "a-b"])(
    "使えないクラス名 %s は 103",
    async (className) => {
      expect(await find(className, {}, master)).toMatchObject({
        status: 400,
        body: { code: 103 },
      });
    },
  );

  it.each<[string, Params]>([
    ["壊れた JSON", { where: "{" }],
    ["オブジェクトでない where", { where: [] }],
    ["未対応の演算子", { where: { title: { $text: {} } } }],
    ["予約フィールドの where", { where: { _secret: "hidden" } }],
    ["予約フィールドの order", { order: "_secret" }],
    ["負の limit", { limit: -1 }],
    ["深すぎる include", { include: "a.b.c.d", where: { title: "none" } }],
    ["distinct", { distinct: "title" }],
  ])("%s は 102", async (_, params) => {
    for (const headers of [{}, master]) {
      expect(await find("Todo", params, headers)).toMatchObject({
        status: 400,
        body: { code: 102 },
      });
    }
  });

  it("無効なセッションは、不正な where より優先して 209", async () => {
    const headers = { "X-Parse-Session-Token": "invalid" };

    expect(await find("Todo", { where: "{" }, headers)).toMatchObject({
      status: 400,
      body: { code: 209 },
    });
  });

  it("同じパラメータの重複は 111", async () => {
    expect(
      await request("Todo?limit=1&limit=2", {
        headers: { "X-Parse-Application-Id": APP_ID },
      }),
    ).toMatchObject({ status: 400, body: { code: 111 } });
  });
});

describe("存在しないクラス", () => {
  beforeEach(async () => {
    await setConfig(db, env, "spreadsheet_id", "spreadsheet");
    await setConfig(db, env, "google_refresh_token", crypto.randomUUID());
    vi.mocked(fetch).mockImplementation((input) => {
      const url = new Request(input).url;
      if (url.startsWith("https://oauth2.googleapis.com/")) {
        return Promise.resolve(
          Response.json({ access_token: "token", expires_in: 3600 }),
        );
      }
      // シートが無いときの Sheets API の応答
      return Promise.resolve(
        url.includes("/values/")
          ? Response.json(
              { error: { status: "INVALID_ARGUMENT", message: "range" } },
              { status: 400 },
            )
          : Response.json({
              properties: { timeZone: "Etc/UTC" },
              sheets: [],
            }),
      );
    });
  });

  it("空の結果を返す", async () => {
    expect(await find("Missing")).toEqual({
      status: 200,
      body: { results: [] },
    });
    expect(await find("Missing", { count: 1 })).toEqual({
      status: 200,
      body: { results: [], count: 0 },
    });
  });

  it("不正な where は 102", async () => {
    expect(
      await find("Missing", { where: { a: { $unknown: 1 } } }),
    ).toMatchObject({ status: 400, body: { code: 102 } });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("ACL", () => {
  const [PUBLIC, USER, GROUP, NONE] = [
    "public0001",
    "user000001",
    "group00001",
    "none000001",
  ];

  beforeEach(async () => {
    await seedGroups([{ name: "editors", users: [BOB] }]);
    await seed("Todo", {
      [PUBLIC]: { title: "a", _public_read: true },
      [USER]: { title: "a", _users_read: [ALICE] },
      [GROUP]: { title: "a", _groups_read: ["editors"] },
      [NONE]: { title: "a", _users_update: [ALICE] },
    });
  });

  it.each<[string, () => Promise<Record<string, string>>, string[]]>([
    ["匿名", () => Promise.resolve({}), [PUBLIC]],
    ["ユーザー", () => login(ALICE), [PUBLIC, USER]],
    ["グループのメンバー", () => login(BOB), [PUBLIC, GROUP]],
    [
      "マスターキー",
      () => Promise.resolve(master),
      [PUBLIC, USER, GROUP, NONE],
    ],
  ])("%s には、読める行と件数だけを返す", async (_, authenticate, ids) => {
    const headers = await authenticate();

    for (const where of [{}, { title: { $regex: "a" } }]) {
      expect(await idsOf("Todo", { where, count: 1 }, headers)).toEqual({
        ids,
        count: ids.length,
      });
    }
  });
});

describe("サブクエリ", () => {
  beforeEach(async () => {
    await seed("Post", {
      open000001: { rank: 1, _public_read: true },
      hidden0001: { rank: 2, _users_read: [ALICE] },
    });
    await seed("Comment", {
      comment001: { post: pointer("Post", "open000001"), _public_read: true },
      comment002: { post: pointer("Post", "hidden0001"), _public_read: true },
    });
  });

  it("対象のクラスにも呼び出し元の ACL を適用する", async () => {
    const where = { post: { $inQuery: { className: "Post", where: {} } } };

    expect((await idsOf("Comment", { where })).ids).toEqual(["comment001"]);
    for (const headers of [await login(ALICE), master]) {
      expect((await idsOf("Comment", { where }, headers)).ids).toEqual([
        "comment001",
        "comment002",
      ]);
    }
  });

  it("使えないクラス名は 103、_User の email の条件は 102", async () => {
    const byQuery = (className: string, where: Params) =>
      find("Comment", { where: { post: { $inQuery: { className, where } } } });

    expect((await byQuery("_Users", {})).body).toMatchObject({ code: 103 });
    expect((await byQuery("_User", { email: "a" })).body).toMatchObject({
      code: 102,
    });
  });
});

describe("組み込みクラス", () => {
  const EMAIL = "alice@example.com";

  beforeEach(async () => {
    await seed("_Users", {
      [ALICE]: {
        username: "alice",
        email: EMAIL,
        authData: { auth0: { id: "sub" } },
        _password_hash: "hash",
        _public_read: true,
      },
      [BOB]: {
        username: "bob",
        email: "bob@example.com",
        _public_read: true,
      },
    });
  });

  it("_User の email と authData は本人とマスターキーにだけ返す", async () => {
    const emails = async (headers: Record<string, string>) => {
      const { body } = await find("_User", { keys: "email,authData" }, headers);
      expect(JSON.stringify(body)).not.toContain("hash");
      return body.results?.map((user) => [user.email, "authData" in user]);
    };

    expect(await emails({})).toEqual([
      [undefined, false],
      [undefined, false],
    ]);
    expect(await emails(await login(ALICE))).toEqual([
      [EMAIL, true],
      [undefined, false],
    ]);
    expect(await emails(master)).toEqual([
      [EMAIL, true],
      ["bob@example.com", false],
    ]);
  });

  it.each<Params>([
    { where: { email: EMAIL } },
    { where: { $or: [{ username: "x" }, { email: EMAIL }] } },
    { where: { "authData.auth0.id": "sub" } },
    { order: "username,-email" },
    { order: "authData.auth0.id" },
  ])("_User への %j はマスターキー以外では 102", async (params) => {
    for (const headers of [{}, await login(ALICE)]) {
      expect(await find("_User", params, headers)).toMatchObject({
        status: 400,
        body: { code: 102 },
      });
    }
    expect((await find("_User", params, master)).status).toBe(200);
  });

  it("他のクラスの email は検索できる", async () => {
    expect(
      await idsOf("Todo", { where: { email: EMAIL }, order: "email" }),
    ).toEqual({ ids: [] });
  });

  it("_Role は _Groups から返す", async () => {
    await seedGroups([{ name: "admin", _public_read: true }]);

    expect((await find("_Role")).body.results).toMatchObject([
      { name: "admin" },
    ]);
  });
});

it("OpenAPI にパラメータとエラーを載せる", () => {
  const doc = api.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "test", version: "0" },
  });
  const operation = doc.paths?.["/classes/{className}"]?.get;

  expect(operation?.parameters).toMatchObject([
    { name: "className", in: "path", required: true },
    ...[
      "where",
      "order",
      "limit",
      "skip",
      "count",
      "keys",
      "excludeKeys",
      "include",
    ].map((name) => ({ name, in: "query", required: false })),
  ]);
  expect(Object.keys(operation?.responses ?? {})).toEqual([
    "200",
    "400",
    "403",
    "429",
    "500",
  ]);
});
