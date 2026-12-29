import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { createApp } from "../app.ts";
import { createSession } from "../auth/index.ts";
import { replaceSheetCache } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs, sessions } from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";
import { RESERVED_COLUMN_METADATA } from "../schema/index.ts";
import { DEFAULT_SHEETS, readSheet } from "../sheets/index.ts";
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

const ALICE = "alice00001";
const BOB = "bob0000001";
const EDITORS = "editors001";
const STAFF = "staff00001";
const HIDDEN = "hidden0001";
const TIME = "2026-12-28T00:00:00.000Z";
const METADATA = { ...RESERVED_COLUMN_METADATA, ...DEFAULT_SHEETS._Groups };
const COLUMNS = Object.keys(METADATA);
const ACL = { "*": { read: true } };
const NOT_FOUND = { status: 404, body: { code: 101 } };

const user = (objectId: string) => ({
  __type: "Pointer",
  className: "_User",
  objectId,
});
const role = (objectId: string) => ({
  __type: "Pointer",
  className: "_Role",
  objectId,
});

const row = (values: Record<string, CellValue>): CellValue[] =>
  COLUMNS.map(
    (column) => ({ createdAt: TIME, updatedAt: TIME, ...values })[column] ?? "",
  );

let fake: ReturnType<typeof fakeClient>;

/** シートの現在の内容をキャッシュに取り込む。 */
async function syncCache() {
  await replaceSheetCache(db, await readSheet(fake.client, "_Groups"), {
    ttlSeconds: 1800,
  });
}

beforeEach(async () => {
  for (const table of [cacheRows, cacheSheets, configs, sessions]) {
    await db.delete(table);
  }
  // 用意していないシートへのアクセスで、実際の API を呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  await setConfig(db, env, "spreadsheet_id", "roles-test");
  fake = fakeClient({
    _Groups: sheet([
      [...COLUMNS],
      Object.values(METADATA).map((metadata) => JSON.stringify(metadata)),
      row({
        objectId: EDITORS,
        name: "editors",
        users: `["${ALICE}"]`,
        groups: '["staff"]',
        _public_read: true,
        _users_update: `["${ALICE}"]`,
        _users_delete: `["${ALICE}"]`,
      }),
      row({ objectId: STAFF, name: "staff", _public_read: true }),
      row({
        objectId: HIDDEN,
        name: "hidden",
        users: `["${ALICE}","${BOB}"]`,
        _users_read: `["${ALICE}"]`,
      }),
    ]),
  });
  await syncCache();
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });
});
afterEach(() => {
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

async function call(
  method: string,
  path: string,
  { body, headers = {} }: { body?: unknown; headers?: object } = {},
) {
  const res = await app.request(
    `/parse/roles${path}`,
    {
      method,
      headers: {
        "X-Parse-Application-Id": APP_ID,
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...headers,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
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

/** シートに保存されている行。 */
async function stored(objectId: unknown) {
  const { rows } = await readSheet(fake.client, "_Groups");
  return rows.find((candidate) => candidate.objectId === objectId)?.values;
}

const expectNoWrites = () => {
  expect(fake.client.updateValues).not.toHaveBeenCalled();
  expect(fake.client.batchUpdateValues).not.toHaveBeenCalled();
  expect(fake.client.clearValues).not.toHaveBeenCalled();
};

describe("POST /roles", () => {
  it("グループを作成し、objectId と createdAt だけを返す", async () => {
    const { status, body } = await call("POST", "", {
      body: { name: "writers", ACL },
    });

    expect(status).toBe(201);
    expect(Object.keys(body).sort()).toEqual(["createdAt", "objectId"]);
    expect(await stored(body.objectId)).toMatchObject({
      name: "writers",
      users: [],
      groups: [],
      createdAt: body.createdAt,
      _public_read: true,
      _public_update: false,
      _public_delete: false,
    });
  });

  it.each([
    ["保存形式の値", [ALICE, BOB, ALICE], ["staff"]],
    ["Pointer", [user(ALICE), user(BOB)], [role(STAFF)]],
    [
      "AddRelation",
      { __op: "AddRelation", objects: [user(ALICE), user(BOB)] },
      { __op: "AddRelation", objects: [role(STAFF)] },
    ],
  ])("メンバーを%sで指定できる", async (_, users, roles) => {
    const { body } = await call("POST", "", {
      body: { name: "writers", users, roles, ACL },
    });

    expect(await stored(body.objectId)).toMatchObject({
      users: [ALICE, BOB],
      groups: ["staff"],
    });
  });

  it("子グループは groups でも指定でき、独自のフィールドも保存する", async () => {
    const { body } = await call("POST", "", {
      body: { name: "writers", groups: ["staff"], note: "memo", ACL },
    });

    expect(await stored(body.objectId)).toMatchObject({
      groups: ["staff"],
      note: "memo",
    });
  });

  it("objectId はマスターキー付きの場合だけ指定できる", async () => {
    const body = { objectId: "custom0001", name: "writers", ACL };

    expect(await call("POST", "", { body })).toMatchObject({
      status: 400,
      body: { code: 105 },
    });
    expectNoWrites();
    expect(await call("POST", "", { body, headers: master })).toMatchObject({
      status: 201,
      body: { objectId: "custom0001" },
    });
  });

  it("ACL が無ければ 142。マスターキーでは公開の読み取りだけを許可する", async () => {
    for (const body of [{ name: "writers" }, { name: "writers", ACL: null }]) {
      expect(await call("POST", "", { body })).toMatchObject({
        status: 400,
        body: { code: 142, error: "ACL is required." },
      });
    }
    expectNoWrites();

    const { status, body } = await call("POST", "", {
      body: { name: "writers" },
      headers: master,
    });
    expect(status).toBe(201);
    expect(await stored(body.objectId)).toMatchObject({
      _public_read: true,
      _public_update: false,
      _public_delete: false,
    });
  });

  it("名前が重複すれば 142。同時に作成しても成功するのは 1 件だけ", async () => {
    expect(
      await call("POST", "", { body: { name: "editors", ACL } }),
    ).toMatchObject({ status: 400, body: { code: 142 } });

    const results = await Promise.all(
      [1, 2].map(() => call("POST", "", { body: { name: "writers", ACL } })),
    );
    expect(results.map(({ status }) => status).sort()).toEqual([201, 400]);
  });

  it("シートのメタデータに制約が無くても、名前の欠落と重複は 142", async () => {
    fake.cells("_Groups")[1]?.fill("");
    const body = { name: "editors", users: [BOB], ACL };

    for (const [method, path, input] of [
      ["POST", "", body],
      ["POST", "", { ACL }],
      ["PUT", `/${STAFF}`, { name: "editors" }],
    ] as const) {
      expect(
        await call(method, path, { body: input, headers: master }),
      ).toMatchObject({ status: 400, body: { code: 142 } });
    }
    expect(await call("POST", "", { body })).toMatchObject({
      body: { code: 142 },
    });
    expectNoWrites();
    // 自身の名前は重複とみなさない
    expect(
      await call("PUT", `/${STAFF}`, {
        body: { name: "staff" },
        headers: master,
      }),
    ).toMatchObject({ status: 200 });
  });

  it.each([
    ["name が無い", {}, 142],
    ["name に使えない文字がある", { name: "role:x" }, 142],
    ["name が文字列でない", { name: 1 }, 111],
    ["予約キーがある", { name: "x", _public_update: true }, 105],
    ["ACL が不正", { name: "x", ACL: { bad: { read: true } } }, 142],
    ["users が配列でない", { name: "x", users: ALICE }, 111],
    ["roles が null", { name: "x", roles: null }, 111],
    ["groups が null", { name: "x", groups: null }, 111],
    ["users の objectId が不正", { name: "x", users: ["short"] }, 142],
    ["users に他のクラスの Pointer", { name: "x", users: [role(STAFF)] }, 142],
    ["roles のグループ名が不正", { name: "x", roles: ["a:b"] }, 142],
    ["roles と groups の両方がある", { name: "x", roles: [], groups: [] }, 142],
    ["存在しないグループの Pointer", { name: "x", roles: [role(ALICE)] }, 142],
    ["読めないグループの Pointer", { name: "x", roles: [role(HIDDEN)] }, 142],
    ["操作に objects が無い", { name: "x", users: { __op: "Add" } }, 111],
    ["未対応の操作", { name: "x", users: { __op: "Batch", ops: [] } }, 119],
  ])("%sなら %i を返し、書き込まない", async (_, fields, code) => {
    expect(await call("POST", "", { body: { ACL, ...fields } })).toMatchObject({
      status: 400,
      body: { code },
    });
    expectNoWrites();
  });
});

describe("GET /roles/:objectId", () => {
  it("users と roles を文字列の配列で返す", async () => {
    expect(await call("GET", `/${EDITORS}`)).toEqual({
      status: 200,
      body: {
        objectId: EDITORS,
        name: "editors",
        users: [ALICE],
        roles: ["staff"],
        createdAt: TIME,
        updatedAt: TIME,
        ACL: {
          "*": { read: true },
          [ALICE]: { write: true },
        },
      },
    });
    // 空のセルも空の配列にする
    expect((await call("GET", `/${STAFF}`)).body).toMatchObject({
      users: [],
      roles: [],
    });
  });

  it("keys と excludeKeys で絞り込む", async () => {
    const { body } = await call(
      "GET",
      `/${EDITORS}?keys=name,roles&excludeKeys=name`,
    );
    expect(Object.keys(body).sort()).toEqual([
      "ACL",
      "createdAt",
      "objectId",
      "roles",
      "updatedAt",
    ]);
  });

  it("読み取り権限が無ければ、存在しない場合と同じ応答にする", async () => {
    const missing = await call("GET", "/missing001");
    expect(missing).toMatchObject(NOT_FOUND);
    expect(await call("GET", "/short")).toEqual(missing);
    expect(await call("GET", `/${HIDDEN}`)).toEqual(missing);
    expect(
      await call("GET", `/${HIDDEN}`, { headers: await login(BOB) }),
    ).toEqual(missing);

    for (const headers of [master, await login(ALICE)]) {
      expect(await call("GET", `/${HIDDEN}`, { headers })).toMatchObject({
        status: 200,
        body: { name: "hidden" },
      });
    }
  });
});

describe("GET /roles", () => {
  const list = async (
    params: Record<string, unknown> = {},
    headers: object = {},
  ) => {
    const query = new URLSearchParams(
      Object.entries(params).map(([key, value]): [string, string] => [
        key,
        typeof value === "string" ? value : JSON.stringify(value),
      ]),
    );
    const { status, body } = await call("GET", `?${query.toString()}`, {
      headers,
    });
    const results = body.results as Record<string, unknown>[] | undefined;
    return { status, body, names: results?.map(({ name }) => name) };
  };

  it("読み取れるグループだけを返し、件数とページングにも反映する", async () => {
    expect((await list()).names).toEqual(["editors", "staff"]);
    expect((await list({}, await login(ALICE))).names).toEqual([
      "editors",
      "staff",
      "hidden",
    ]);
    expect((await list({}, master)).names).toHaveLength(3);

    const page = await list({ order: "-name", limit: 1, skip: 1, count: 1 });
    expect(page.names).toEqual(["editors"]);
    expect(page.body.count).toBe(2);
  });

  it("order の roles は groups と同じ順に並べる", async () => {
    await call("PUT", `/${STAFF}`, {
      body: { roles: ["another"] },
      headers: master,
    });
    await syncCache();

    for (const name of ["roles", "groups"]) {
      expect((await list({ order: name })).names).toEqual(["staff", "editors"]);
      expect((await list({ order: `-${name}` })).names).toEqual([
        "editors",
        "staff",
      ]);
    }
  });

  it.each<[string, unknown, string[]]>([
    ["name", { name: "staff" }, ["staff"]],
    ["正規表現", { name: { $regex: "^ed" } }, ["editors"]],
    ["users の objectId", { users: ALICE }, ["editors", "hidden"]],
    ["users の Pointer", { users: user(BOB) }, ["hidden"]],
    ["$in の Pointer", { users: { $in: [user(BOB)] } }, ["hidden"]],
    ["roles の名前", { roles: "staff" }, ["editors"]],
    ["roles の Pointer", { roles: role(STAFF) }, ["editors"]],
    ["存在しない roles の Pointer", { roles: role(ALICE) }, []],
    [
      "$or の中",
      { $or: [{ groups: { $in: [role(STAFF)] } }, { users: user(BOB) }] },
      ["editors", "hidden"],
    ],
  ])("where で検索できる: %s", async (_, where, names) => {
    expect((await list({ where }, master)).names).toEqual(names);
  });

  it("サブクエリで検索できる", async () => {
    const names = async (where: unknown, headers = {}) =>
      (await list({ where }, headers)).names;
    const inQuery = (name: string) => ({
      roles: { $inQuery: { className: "_Role", where: { name } } },
    });

    expect(await names(inQuery("staff"))).toEqual(["editors"]);
    expect(await names(inQuery("hidden"))).toEqual([]);
  });

  it("include で独自のフィールドの Pointer を展開する", async () => {
    await call("PUT", `/${EDITORS}`, {
      body: { parent: role(STAFF), secret: role(HIDDEN) },
      headers: master,
    });
    const include = "parent,secret,users";
    const expected = {
      parent: { __type: "Object", className: "_Role", name: "staff" },
      // 読み取れない参照先と、文字列の配列は展開しない
      secret: role(HIDDEN),
      users: [ALICE],
    };

    expect(
      (await call("GET", `/${EDITORS}?include=${include}`)).body,
    ).toMatchObject(expected);
    const { body } = await list({ where: { name: "editors" }, include });
    expect(body.results).toMatchObject([expected]);
  });

  it("読み取れないグループの Pointer では検索できない", async () => {
    await call("PUT", `/${STAFF}`, {
      body: { roles: ["hidden"] },
      headers: master,
    });
    await syncCache();
    const where = { roles: role(HIDDEN) };

    expect((await list({ where })).names).toEqual([]);
    expect((await list({ where }, master)).names).toEqual(["staff"]);
  });

  it.each([
    { where: "{" },
    { where: [] },
    { where: { _public_read: true } },
    { where: { roles: "a", groups: "b" } },
    { where: { $or: Array.from({ length: 101 }, () => ({})) } },
    { limit: "-1" },
    { distinct: "name" },
    { include: "a.b.c.d" },
  ])("不正なクエリ %j は 102", async (params) => {
    expect(await list(params)).toMatchObject({
      status: 400,
      body: { code: 102 },
    });
  });

  it("シートが無ければ空の結果を返す", async () => {
    await db.delete(cacheRows);
    await db.delete(cacheSheets);
    await setConfig(db, env, "google_refresh_token", crypto.randomUUID());
    vi.mocked(fetch).mockImplementation((input) =>
      Promise.resolve(
        new Request(input).url.startsWith("https://oauth2.googleapis.com/")
          ? Response.json({
              access_token: "token",
              expires_in: 3600,
              token_type: "Bearer",
            })
          : Response.json({
              properties: { timeZone: "UTC" },
              sheets: [],
            }),
      ),
    );

    expect((await list()).body).toEqual({ results: [] });
    expect((await list({ count: 1 })).body).toEqual({ results: [], count: 0 });
  });
});

describe("PUT /roles/:objectId", () => {
  it("送ったフィールドだけを更新し、updatedAt だけを返す", async () => {
    const { status, body } = await call("PUT", `/${EDITORS}`, {
      body: { name: "authors", ACL: null },
      headers: await login(ALICE),
    });

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["updatedAt"]);
    expect(await stored(EDITORS)).toMatchObject({
      name: "authors",
      users: [ALICE],
      groups: ["staff"],
      updatedAt: body.updatedAt,
      _users_update: [ALICE],
    });
  });

  it("AddRelation と RemoveRelation でメンバーを増減する", async () => {
    const put = (body: unknown) =>
      call("PUT", `/${EDITORS}`, { body, headers: master });

    await put({
      users: { __op: "AddRelation", objects: [user(ALICE), user(BOB)] },
      roles: { __op: "RemoveRelation", objects: [role(STAFF)] },
    });
    expect(await stored(EDITORS)).toMatchObject({
      users: [ALICE, BOB],
      groups: [],
    });

    await put({ users: { __op: "RemoveRelation", objects: [user(ALICE)] } });
    expect(await stored(EDITORS)).toMatchObject({ users: [BOB] });

    await put({ users: { __op: "Delete" } });
    expect(await stored(EDITORS)).toMatchObject({ users: [] });
  });

  it("ACL を置き換える", async () => {
    await call("PUT", `/${EDITORS}`, {
      body: { ACL: { "role:staff": { write: true } } },
      headers: master,
    });
    expect(await stored(EDITORS)).toMatchObject({
      _public_read: false,
      _users_update: [],
      _groups_update: ["staff"],
      _groups_delete: ["staff"],
    });
  });

  it("自身の名前はそのまま送れ、他のグループの名前は 142", async () => {
    const put = (name: string) =>
      call("PUT", `/${EDITORS}`, { body: { name }, headers: master });

    expect((await put("editors")).status).toBe(200);
    expect(await put("staff")).toMatchObject({
      status: 400,
      body: { code: 142 },
    });
  });

  it("更新権限が無ければ、読み取れるグループでも 101", async () => {
    for (const headers of [{}, await login(BOB)]) {
      expect(
        await call("PUT", `/${EDITORS}`, {
          body: { users: [user(BOB)] },
          headers,
        }),
      ).toMatchObject(NOT_FOUND);
    }
    expectNoWrites();
  });

  it("追加したメンバーは、次のリクエストからグループの権限を得る", async () => {
    await call("PUT", `/${HIDDEN}`, {
      body: { ACL: { "role:staff": { read: true } } },
      headers: master,
    });
    expect(
      await call("GET", `/${HIDDEN}`, { headers: await login(BOB) }),
    ).toMatchObject(NOT_FOUND);

    await call("PUT", `/${STAFF}`, {
      body: { users: { __op: "AddRelation", objects: [user(BOB)] } },
      headers: master,
    });
    expect(
      await call("GET", `/${HIDDEN}`, { headers: await login(BOB) }),
    ).toMatchObject({ status: 200, body: { name: "hidden" } });
  });

  it("パスと異なる objectId は 105。同じなら無視する", async () => {
    const put = (objectId: string) =>
      call("PUT", `/${EDITORS}`, { body: { objectId }, headers: master });

    expect(await put(STAFF)).toMatchObject({ body: { code: 105 } });
    expect((await put(EDITORS)).status).toBe(200);
  });

  it("予約キーは 105", async () => {
    expect(
      await call("PUT", `/${EDITORS}`, {
        body: { _users_update: [BOB] },
        headers: master,
      }),
    ).toMatchObject({ status: 400, body: { code: 105 } });
    expectNoWrites();
  });
});

describe("DELETE /roles/:objectId", () => {
  it("行を空欄にして {} を返し、再 DELETE は 101", async () => {
    const headers = await login(ALICE);

    expect(await call("DELETE", `/${EDITORS}`, { headers })).toEqual({
      status: 200,
      body: {},
    });
    expect(fake.cells("_Groups")[2]?.every((cell) => cell === "")).toBe(true);
    expect(await call("DELETE", `/${EDITORS}`, { headers })).toMatchObject(
      NOT_FOUND,
    );
  });

  it("削除権限が無ければ 101。マスターキーは ACL をバイパスする", async () => {
    expect(await call("DELETE", `/${STAFF}`)).toMatchObject(NOT_FOUND);
    expectNoWrites();
    expect(
      (await call("DELETE", `/${STAFF}`, { headers: master })).status,
    ).toBe(200);
  });
});

describe("共通の検査", () => {
  const requests: [string, string, unknown?][] = [
    ["POST", "", { name: "writers", ACL }],
    ["GET", ""],
    ["GET", `/${EDITORS}`],
    ["PUT", `/${EDITORS}`, { name: "authors" }],
    ["DELETE", `/${EDITORS}`],
  ];

  it.each(requests)(
    "%s /roles%s は、無効なセッションなら 209、App ID が無ければ 403",
    async (method, path, body) => {
      expect(
        await call(method, path, {
          body,
          headers: { "X-Parse-Session-Token": "invalid" },
        }),
      ).toMatchObject({ status: 400, body: { code: 209 } });
      expect(
        await call(method, path, {
          body,
          headers: { "X-Parse-Application-Id": "" },
        }),
      ).toMatchObject({ status: 403, body: { code: 119 } });
      expectNoWrites();
    },
  );

  it("OpenAPI に 5 つの操作を載せる", () => {
    const { paths } = api.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "test", version: "0" },
    });
    expect(Object.keys(paths?.["/roles"] ?? {}).sort()).toEqual([
      "get",
      "post",
    ]);
    expect(Object.keys(paths?.["/roles/{objectId}"] ?? {}).sort()).toEqual([
      "delete",
      "get",
      "put",
    ]);
  });
});
