import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createApp } from "../app.ts";
import { createSession, hashPassword } from "../auth/index.ts";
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
const api = createParseApi();
const app = createApp({ parseApi: api });

const ALICE = "alice00001";
const AUTH0 = "auth000001";
const BROKEN = "broken0001";
const TIME = "2026-12-28T00:00:00.000Z";
const PASSWORD = crypto.randomUUID();
const TOKEN = /^r:[A-Za-z0-9_-]{43}$/;
const INVALID_LOGIN = {
  status: 404,
  body: { code: 101, error: "Invalid username/password." },
};
const INVALID_SESSION = { status: 400, body: { code: 209 } };
const master = { "X-Parse-Master-Key": MASTER_KEY };

let passwordHash: string;

async function seedUsers(users: Record<string, Record<string, unknown>>) {
  const entries = Object.entries(users);
  await replaceSheetCache(
    db,
    {
      sheetName: "_Users",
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

async function send(path: string, init: RequestInit = {}) {
  const res = await app.request(
    `/parse${path}`,
    { ...init, headers: { "X-Parse-Application-Id": APP_ID, ...init.headers } },
    env,
    createExecutionContext(),
  );
  const body: Record<string, unknown> = await res.json();
  return { status: res.status, body };
}

const post = (path: string, body: unknown) =>
  send(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const loginByQuery = (params: Record<string, string>) =>
  send(`/login?${new URLSearchParams(params).toString()}`);
const withToken = (token: string) => ({ "X-Parse-Session-Token": token });

async function issue(userObjectId = ALICE, ttlSeconds = 60) {
  return createSession(db, { userObjectId, ttlSeconds });
}

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});
beforeEach(async () => {
  for (const table of [cacheRows, cacheSheets, configs, sessions]) {
    await db.delete(table);
  }
  // 実際の Google API を呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  await seedUsers({
    [ALICE]: {
      username: "alice",
      email: "alice@example.com",
      emailVerified: false,
      authData: { auth0: { id: "sub" } },
      sessionToken: "from-sheet",
      _password_hash: passwordHash,
      _users_read: [ALICE],
    },
    [AUTH0]: { username: "auth0", authData: { auth0: { id: "sub2" } } },
    [BROKEN]: { username: "broken", _password_hash: "broken" },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("/login", () => {
  it.each([
    [
      "パスワードが変わった",
      (hash: string) =>
        `UPDATE cache_rows SET data = json_set(data, '$._password_hash', '${hash}')`,
    ],
    ["ユーザーが削除された", () => "DELETE FROM cache_rows"],
  ])("照合の後に%sら、発行したセッションを取り消す", async (_, statement) => {
    const change = statement(await hashPassword(crypto.randomUUID()));
    // 照合とセッションの発行の間に、別のリクエストの変更が済んだ状態を作る
    await testEnv.DB.exec(
      `CREATE TRIGGER change_user BEFORE INSERT ON sessions BEGIN ${change} WHERE object_id = '${ALICE}'; END`,
    );
    try {
      expect(
        await post("/login", { username: "alice", password: PASSWORD }),
      ).toMatchObject(INVALID_LOGIN);
      expect(await db.select().from(sessions)).toEqual([]);
    } finally {
      await testEnv.DB.exec("DROP TRIGGER change_user");
    }
  });

  it.each([
    ["GET", loginByQuery],
    ["POST", (params: Record<string, string>) => post("/login", params)],
  ])("%s は本人向けのユーザーとトークンを返す", async (_method, login) => {
    const { status, body } = await login({
      username: "alice",
      password: PASSWORD,
    });

    expect(status).toBe(200);
    expect(body).toEqual({
      objectId: ALICE,
      createdAt: TIME,
      updatedAt: TIME,
      username: "alice",
      email: "alice@example.com",
      emailVerified: false,
      authData: { auth0: { id: "sub" } },
      ACL: { [ALICE]: { read: true } },
      sessionToken: expect.stringMatching(TOKEN) as string,
    });
    const [session] = await db.select().from(sessions);
    expect(session).toMatchObject({
      token: body.sessionToken,
      userObjectId: ALICE,
    });
  });

  it("SDK が本文で送る形式を受け付ける", async () => {
    const { status } = await send("/login", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({
        _method: "GET",
        username: "alice",
        password: PASSWORD,
      }),
    });

    expect(status).toBe(200);
  });

  it("email でログインでき、username も指定すれば両方の一致を求める", async () => {
    const email = "alice@example.com";

    for (const extra of [{}, { username: "" }, { username: "alice" }]) {
      expect(
        await post("/login", { ...extra, email, password: PASSWORD }),
      ).toMatchObject({ status: 200, body: { objectId: ALICE } });
    }
    expect(
      await post("/login", { username: "auth0", email, password: PASSWORD }),
    ).toEqual(INVALID_LOGIN);
  });

  it.each([
    ["パスワード違い", "alice", "wrong"],
    ["存在しないユーザー", "nobody", PASSWORD],
    ["大文字と小文字の違い", "Alice", PASSWORD],
    ["パスワードの無いユーザー", "auth0", PASSWORD],
    ["壊れたハッシュ", "broken", PASSWORD],
  ])("%sは同じ 101 で、鍵導出も行う", async (_name, username, password) => {
    const derive = vi.spyOn(crypto.subtle, "deriveBits");

    expect(await post("/login", { username, password })).toEqual(INVALID_LOGIN);
    expect(derive).toHaveBeenCalledOnce();
    expect(await db.select().from(sessions)).toEqual([]);
  });

  it.each([
    [{ password: PASSWORD }, 200],
    [{ username: "", password: PASSWORD }, 200],
    [{ username: "alice" }, 201],
    [{ username: "alice", password: "" }, 201],
    [{ username: 1, password: PASSWORD }, 111],
  ])("入力の誤り（%#）はコード %i 相当のエラー", async (body, code) => {
    expect(await post("/login", body)).toMatchObject({
      status: 400,
      body: { code },
    });
  });

  it("verify_user_emails が有効なら、未確認のユーザーは 205", async () => {
    await setConfig(db, env, "verify_user_emails", true);

    expect(
      await post("/login", { username: "alice", password: PASSWORD }),
    ).toEqual({
      status: 400,
      body: { code: 205, error: "User email is not verified." },
    });
    expect(
      await post("/login", { username: "alice", password: "wrong" }),
    ).toEqual(INVALID_LOGIN);

    await seedUsers({
      [ALICE]: {
        username: "alice",
        emailVerified: true,
        _password_hash: passwordHash,
      },
    });
    expect(
      await post("/login", { username: "alice", password: PASSWORD }),
    ).toMatchObject({ status: 200 });
  });

  it("有効期間に session_ttl_seconds を使う", async () => {
    await setConfig(db, env, "session_ttl_seconds", 120);
    await post("/login", { username: "alice", password: PASSWORD });

    const [session] = await db.select().from(sessions);
    expect(session && session.expiresAt - session.createdAt).toBe(120);
  });

  it("無効なトークンが付いていてもログインできる", async () => {
    const query = new URLSearchParams({
      username: "alice",
      password: PASSWORD,
    });

    expect(
      await send(`/login?${query.toString()}`, { headers: withToken("bad") }),
    ).toMatchObject({ status: 200 });
  });

  it("App ID が無ければ 403", async () => {
    expect(
      await send("/login", { headers: { "X-Parse-Application-Id": "" } }),
    ).toMatchObject({ status: 403, body: { code: 119 } });
  });
});

describe("POST /logout", () => {
  it("送られたセッションだけを失効させる", async () => {
    const { token } = await issue();
    const other = await issue();
    const init = { method: "POST", headers: withToken(token) };

    expect(await send("/logout", init)).toEqual({ status: 200, body: {} });
    expect(await send("/logout", init)).toMatchObject(INVALID_SESSION);
    expect(
      await send("/users/me", { headers: withToken(other.token) }),
    ).toMatchObject({ status: 200 });
  });
});

describe("GET /users/me", () => {
  it("本人向けのユーザーを、送られたトークンを付けて返す", async () => {
    const { token } = await issue();

    const { status, body } = await send("/users/me", {
      headers: withToken(token),
    });

    expect(status).toBe(200);
    expect(body).toMatchObject({
      objectId: ALICE,
      email: "alice@example.com",
      authData: { auth0: { id: "sub" } },
      sessionToken: token,
    });
    expect(body).not.toHaveProperty("_password_hash");
  });

  it("ユーザーが存在しなければ 209", async () => {
    const { token } = await issue("deleted001");

    expect(
      await send("/users/me", { headers: withToken(token) }),
    ).toMatchObject(INVALID_SESSION);
  });
});

describe("GET /sessions/me", () => {
  it("ユーザーの Pointer と期限を返す", async () => {
    const { token, expiresAt } = await issue();

    expect(await send("/sessions/me", { headers: withToken(token) })).toEqual({
      status: 200,
      body: {
        sessionToken: token,
        user: { __type: "Pointer", className: "_User", objectId: ALICE },
        createdAt: new Date((expiresAt - 60) * 1000).toISOString(),
        expiresAt: {
          __type: "Date",
          iso: new Date(expiresAt * 1000).toISOString(),
        },
        restricted: false,
      },
    });
  });
});

describe.each([
  ["POST", "/logout"],
  ["GET", "/users/me"],
  ["GET", "/sessions/me"],
])("%s %s のセッション検証", (method, path) => {
  it("トークンが無ければ 206、無効か期限切れなら 209", async () => {
    const expired = await issue(ALICE, 0);

    for (const extra of [{}, master]) {
      expect(await send(path, { method, headers: extra })).toMatchObject({
        status: 400,
        body: { code: 206 },
      });
      for (const token of ["bad", `r:${"A".repeat(43)}`, expired.token]) {
        expect(
          await send(path, {
            method,
            headers: { ...extra, ...withToken(token) },
          }),
        ).toMatchObject(INVALID_SESSION);
      }
    }
  });

  it("マスターキーがあっても、トークンのセッションを使う", async () => {
    const { token } = await issue();

    expect(
      await send(path, {
        method,
        headers: { ...master, ...withToken(token) },
      }),
    ).toMatchObject({ status: 200 });
  });

  it("App ID が無ければ 403", async () => {
    expect(
      await send(path, { method, headers: { "X-Parse-Application-Id": "" } }),
    ).toMatchObject({ status: 403, body: { code: 119 } });
  });
});

it("OpenAPI に 5 つの操作を載せる", () => {
  const { paths } = api.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "test", version: "0" },
  });

  expect(paths?.["/login"]?.get?.parameters).toMatchObject([
    { name: "username", in: "query" },
    { name: "email", in: "query" },
    { name: "password", in: "query" },
  ]);
  expect(paths?.["/login"]?.post?.requestBody).toMatchObject({
    required: true,
  });
  expect(paths?.["/logout"]?.post).toBeDefined();
  expect(paths?.["/users/me"]?.get).toBeDefined();
  expect(paths?.["/sessions/me"]?.get).toBeDefined();
});
