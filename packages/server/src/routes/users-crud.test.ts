import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { ACL_COLUMNS, RESERVED_COLUMNS } from "@sheetdb/shared";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { groupSeeder } from "../../test/seed-groups.ts";
import { createApp } from "../app.ts";
import {
  createSession,
  getSession,
  hashPassword,
  verifyPassword,
} from "../auth/index.ts";
import { ingestSheet } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import {
  cacheRows,
  cacheSheets,
  configs,
  emailTokens,
  sessions,
} from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import { NoopEmailProvider } from "../email/provider.ts";
import { createEmailToken, getEmailToken } from "../email/tokens.ts";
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
const seedGroups = groupSeeder(db);
const api = createParseApi();
const app = createApp({ parseApi: api });
const master = { "X-Parse-Master-Key": MASTER_KEY };

const ALICE = "alice00001";
const BOB = "bob0000001";
/** 本人とグループ `staff` だけが読め、本人も更新・削除できないユーザー。 */
const CAROL = "carol00001";
const TIME = "2026-01-01T00:00:00.000Z";
const PASSWORD = crypto.randomUUID();
const NEW_PASSWORD = crypto.randomUUID();
const NOT_FOUND = { status: 404, body: { code: 101 } };
const failure = (code: number) => ({ status: 400, body: { code } });
const COLUMNS = [
  ...RESERVED_COLUMNS,
  "username",
  "email",
  "emailVerified",
  "_password_hash",
  "authData",
  "score",
];

let passwordHash: string;
let fake: ReturnType<typeof fakeClient>;

const line = (values: Record<string, CellValue>): CellValue[] =>
  COLUMNS.map((column) => values[column] ?? "");

/** 既定 ACL（public read と、本人の read / write）のセル。 */
const ownedBy = (objectId: string) => ({
  _public_read: true,
  _users_read: `["${objectId}"]`,
  _users_update: `["${objectId}"]`,
  _users_delete: `["${objectId}"]`,
});

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});
beforeEach(async () => {
  for (const table of [
    cacheRows,
    cacheSheets,
    configs,
    emailTokens,
    sessions,
  ]) {
    await db.delete(table);
  }
  // 用意していないシートへのアクセスで、実際の API を呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  vi.spyOn(console, "warn").mockReturnValue();
  await setConfig(db, env, "spreadsheet_id", "users-crud-test");
  const base = {
    createdAt: TIME,
    updatedAt: TIME,
    _password_hash: passwordHash,
  };
  fake = fakeClient({
    _Users: sheet([
      [...COLUMNS],
      line({
        username: '{"type":"string","required":true,"unique":true}',
        email: '{"type":"string","unique":true}',
        emailVerified: '{"type":"boolean"}',
        _password_hash: '{"type":"string"}',
        authData: '{"type":"object","unique":true}',
        score: '{"type":"number"}',
      }),
      line({
        ...base,
        ...ownedBy(ALICE),
        objectId: ALICE,
        username: "alice",
        email: "alice@example.com",
        emailVerified: true,
        authData: '{"auth0":{"id":"sub"}}',
        score: 1,
      }),
      line({
        ...base,
        ...ownedBy(BOB),
        objectId: BOB,
        username: "bob",
        email: "bob@example.com",
        score: 2,
      }),
      line({
        ...base,
        objectId: CAROL,
        username: "carol",
        _users_read: `["${CAROL}"]`,
        _groups_read: '["staff"]',
      }),
    ]),
  });
  await ingestSheet(fake.client, db, "_Users", { ttlSeconds: 1800 });
  await seedGroups([]);
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });
});
afterEach(() => {
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

async function send(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
) {
  const ctx = createExecutionContext();
  const res = await app.request(
    `/parse/users${path}`,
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
    ctx,
  );
  const json: Record<string, unknown> = await res.json();
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: json };
}

const get = (path: string, headers?: Record<string, string>) =>
  send("GET", path, headers);
const put = (
  objectId: string,
  body: unknown,
  headers?: Record<string, string>,
) => send("PUT", `/${objectId}`, headers, body);
const del = (objectId: string, headers?: Record<string, string>) =>
  send("DELETE", `/${objectId}`, headers);

async function login(userObjectId: string) {
  const { token } = await createSession(db, { userObjectId, ttlSeconds: 60 });
  return { "X-Parse-Session-Token": token };
}
const isAlive = async (headers: Awaited<ReturnType<typeof login>>) =>
  (await getSession(db, headers["X-Parse-Session-Token"])) !== undefined;

/** `run` の間、D1 の `table` からの削除を失敗させる。 */
async function failDeletes(table: string, run: () => Promise<void>) {
  await testEnv.DB.exec(
    `CREATE TRIGGER fail_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'failed'); END`,
  );
  try {
    await run();
  } finally {
    await testEnv.DB.exec("DROP TRIGGER fail_delete");
  }
}

/** シートの指定行（1 始まり）を、カラム名をキーにして返す。 */
function rowOf(rowNumber: number): Record<string, CellValue> {
  const cells = fake.cells("_Users");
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
  expect(fake.client.clearValues).not.toHaveBeenCalled();
}

const query = (params: Record<string, string>) =>
  `?${new URLSearchParams(params).toString()}`;
const usersOf = ({ body }: { body: Record<string, unknown> }) =>
  body.results as Record<string, unknown>[];
const namesOf = (response: { body: Record<string, unknown> }) =>
  usersOf(response).map(({ username }) => username);

describe("GET /users", () => {
  it("読めるユーザーだけを返し、email と authData は本人の行にだけ付ける", async () => {
    const anonymous = await get("");
    expect(anonymous.status).toBe(200);
    expect(namesOf(anonymous)).toEqual(["alice", "bob"]);
    expect(JSON.stringify(anonymous.body)).not.toMatch(
      /example\.com|auth0|pbkdf2|_password_hash/,
    );

    const [alice, bob] = usersOf(await get("", await login(ALICE)));
    expect(alice).toMatchObject({
      email: "alice@example.com",
      authData: { auth0: { id: "sub" } },
    });
    expect(bob).not.toHaveProperty("email");
  });

  it("本人とグループの権限で絞り込む", async () => {
    await seedGroups([{ name: "staff", users: [BOB] }]);

    expect(namesOf(await get("", await login(ALICE)))).not.toContain("carol");
    expect(namesOf(await get("", await login(BOB)))).toContain("carol");
    expect(namesOf(await get("", await login(CAROL)))).toContain("carol");
  });

  it("マスターキーは全員の email を返すが、ハッシュは返さない", async () => {
    const response = await get("", master);

    expect(namesOf(response)).toEqual(["alice", "bob", "carol"]);
    expect(usersOf(response)[1]).toMatchObject({ email: "bob@example.com" });
    expect(JSON.stringify(response.body)).not.toMatch(/pbkdf2|_password_hash/);
  });

  it("where / order / limit / count / keys を適用する", async () => {
    expect(
      await get(
        query({
          where: '{"score":{"$gt":0}}',
          order: "-score",
          limit: "1",
          count: "1",
          keys: "username",
        }),
      ),
    ).toEqual({
      status: 200,
      body: {
        count: 2,
        results: [
          {
            objectId: BOB,
            createdAt: TIME,
            updatedAt: TIME,
            username: "bob",
            ACL: { "*": { read: true }, [BOB]: { read: true, write: true } },
          },
        ],
      },
    });
  });

  it("サブクエリにも読み取り権限を適用する", async () => {
    const path = query({
      where: JSON.stringify({
        username: {
          $select: { query: { className: "_User" }, key: "username" },
        },
      }),
    });
    expect(namesOf(await get(path))).toEqual(["alice", "bob"]);
    expect(namesOf(await get(path, master))).toHaveLength(3);
  });

  it.each([
    { where: '{"email":"bob@example.com"}' },
    { where: '{"$or":[{"authData.auth0.id":"sub"}]}' },
    { order: "email" },
    { order: "username,-authData" },
  ])("%o は、マスターキー以外では 102", async (params) => {
    for (const headers of [{}, await login(ALICE)]) {
      expect(await get(query(params), headers)).toMatchObject(failure(102));
    }
    expect(await get(query(params), master)).toMatchObject({ status: 200 });
  });
});

describe("GET /users/:objectId", () => {
  it("本人とマスターキーにだけ email と authData を返す", async () => {
    for (const headers of [await login(ALICE), master]) {
      expect(await get(`/${ALICE}`, headers)).toMatchObject({
        status: 200,
        body: {
          objectId: ALICE,
          email: "alice@example.com",
          authData: { auth0: { id: "sub" } },
        },
      });
    }
    for (const headers of [{}, await login(BOB)]) {
      const { status, body } = await get(`/${ALICE}`, headers);
      expect(status).toBe(200);
      expect(body).toMatchObject({ username: "alice" });
      expect(body).not.toHaveProperty("email");
      expect(body).not.toHaveProperty("authData");
      expect(body).not.toHaveProperty("_password_hash");
    }
  });

  it("keys と excludeKeys を適用する", async () => {
    const { body } = await get(
      `/${ALICE}?keys=username,score&excludeKeys=score`,
    );
    expect(Object.keys(body).sort()).toEqual([
      "ACL",
      "createdAt",
      "objectId",
      "updatedAt",
      "username",
    ]);
  });

  it("include で Pointer を展開し、参照先の email は本人以外に返さない", async () => {
    await db
      .update(cacheRows)
      .set({
        data: {
          username: "alice",
          manager: { __type: "Pointer", className: "_User", objectId: BOB },
        },
      })
      .where(eq(cacheRows.objectId, ALICE));

    const { status, body } = await get(
      `/${ALICE}?include=manager`,
      await login(ALICE),
    );

    expect(status).toBe(200);
    expect(body.manager).toMatchObject({
      __type: "Object",
      className: "_User",
      username: "bob",
    });
    expect(body.manager).not.toHaveProperty("email");
    expect(await get(`/${ALICE}?include=a.b.c.d`)).toMatchObject(failure(102));
  });

  it("存在しない、形式が誤っている、読めないユーザーは 101", async () => {
    for (const objectId of ["missing001", "short", CAROL]) {
      expect(await get(`/${objectId}`, await login(ALICE))).toMatchObject(
        NOT_FOUND,
      );
    }
    expect(await get(`/${CAROL}`, await login(CAROL))).toMatchObject({
      status: 200,
    });
    expect(await get(`/${CAROL}`, master)).toMatchObject({ status: 200 });
  });

  it("/users/me は、セッションのユーザーを返すまま", async () => {
    expect(await get("/me", await login(BOB))).toMatchObject({
      status: 200,
      body: { objectId: BOB },
    });
  });
});

it("無効なセッションは、どのルートでも 209", async () => {
  const headers = { "X-Parse-Session-Token": "bad" };
  for (const response of [
    await get("", headers),
    await get(`/${ALICE}`, headers),
    await put(ALICE, { score: 2 }, headers),
    await del(ALICE, headers),
  ]) {
    expect(response).toMatchObject(failure(209));
  }
  expectNothingWritten();
});

describe("PUT /users/:objectId", () => {
  it("本人は更新でき、updatedAt だけを返す", async () => {
    const { status, body } = await put(
      ALICE,
      { username: "alice2", score: 5, objectId: ALICE, createdAt: "x" },
      await login(ALICE),
    );

    expect(status).toBe(200);
    expect(body).toEqual({ updatedAt: rowOf(3).updatedAt });
    expect(rowOf(3)).toMatchObject({
      username: "alice2",
      score: 5,
      createdAt: TIME,
      email: "alice@example.com",
      emailVerified: true,
      _password_hash: passwordHash,
    });
    expect(await get(`/${ALICE}`)).toMatchObject({
      body: { username: "alice2" },
    });
  });

  it("原子操作は、適用後の値も返す", async () => {
    const { body } = await put(
      ALICE,
      { score: { __op: "Increment", amount: 2 } },
      await login(ALICE),
    );
    expect(body).toEqual({ updatedAt: rowOf(3).updatedAt, score: 3 });
  });

  it("本人以外は、ACL で許可されていてもユーザーの有無によらず 206", async () => {
    fake.cells("_Users")[2]![COLUMNS.indexOf("_public_update")] = true;
    await ingestSheet(fake.client, db, "_Users", { ttlSeconds: 1800 });

    for (const headers of [{}, await login(BOB)]) {
      for (const objectId of [ALICE, "missing001"]) {
        expect(await put(objectId, { score: 9 }, headers)).toMatchObject(
          failure(206),
        );
      }
    }
    expectNothingWritten();
  });

  it("本人でも更新権限が無ければ 101、マスターキーなら更新できる", async () => {
    expect(await put(CAROL, { score: 9 }, await login(CAROL))).toMatchObject(
      NOT_FOUND,
    );
    expectNothingWritten();

    expect(await put(CAROL, { score: 9 }, master)).toMatchObject({
      status: 200,
    });
    expect(rowOf(5).score).toBe(9);
  });

  it("存在しない、または形式の誤った objectId は 101", async () => {
    for (const objectId of ["missing001", "short"]) {
      expect(await put(objectId, { score: 9 }, master)).toMatchObject(
        NOT_FOUND,
      );
    }
  });

  it.each([
    [105, { _password_hash: "x" }],
    [105, { _public_read: true }],
    [105, { objectId: BOB }],
    [111, { username: 1 }],
    [111, { email: 1 }],
    [111, { score: "x" }],
    [111, { emailVerified: "true" }],
    [111, { emailVerified: { __op: "Delete" } }],
    [119, { emailVerified: true }],
    [119, { emailVerified: null }],
    [125, { email: "not-an-address" }],
    [142, { ACL: { bad: { read: true } } }],
    [200, { username: "" }],
    [200, { username: null }],
    [201, { password: "" }],
    [201, { password: null }],
    [202, { username: "bob" }],
    [203, { email: "bob@example.com" }],
    [252, { authData: { auth0: { id: "other" } } }],
    [252, { authData: {} }],
    [252, { authData: null }],
    [252, { authData: { __op: "Delete" } }],
  ])("%i: %o", async (code, body) => {
    expect(await put(ALICE, body, await login(ALICE))).toMatchObject(
      failure(code),
    );
    expectNothingWritten();
  });

  it("マスターキーは authData と emailVerified を変更できる", async () => {
    expect(
      await put(
        BOB,
        { authData: { auth0: { id: "sub2" } }, emailVerified: true },
        master,
      ),
    ).toMatchObject({ status: 200 });
    expect(rowOf(4)).toMatchObject({
      authData: '{"auth0":{"id":"sub2"}}',
      emailVerified: true,
    });
  });

  it("マスターキーでも、使用中の authData は 142", async () => {
    expect(
      await put(BOB, { authData: { auth0: { id: "sub" } } }, master),
    ).toMatchObject(failure(142));
    expectNothingWritten();
  });

  it("ACL を置き換えても、本人の権限は残る", async () => {
    await put(ALICE, { ACL: { [BOB]: { read: true } } }, await login(ALICE));
    expect(rowOf(3)).toMatchObject({
      _public_read: false,
      _users_read: `["${ALICE}","${BOB}"]`,
      _users_update: `["${ALICE}"]`,
      _users_delete: `["${ALICE}"]`,
    });

    await put(ALICE, { ACL: null }, await login(ALICE));
    expect(rowOf(3)._users_update).toBe(`["${ALICE}"]`);

    await put(ALICE, { ACL: {} }, master);
    for (const column of ACL_COLUMNS) {
      expect(rowOf(3)[column]).toBe(
        column.startsWith("_public_") ? false : "[]",
      );
    }
  });
});

describe("パスワードの変更", () => {
  it("再ハッシュし、使用中のもの以外のセッションとリセット用トークンを失効させる", async () => {
    const current = await login(ALICE);
    const old = await login(ALICE);
    const other = await login(BOB);
    const reset = await createEmailToken(db, {
      userObjectId: ALICE,
      kind: "reset",
    });

    const { status, body } = await put(
      ALICE,
      { password: NEW_PASSWORD },
      current,
    );

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["updatedAt"]);
    const row = rowOf(3);
    expect(
      await verifyPassword(NEW_PASSWORD, String(row._password_hash)),
    ).toMatchObject({ ok: true });
    expect(row).not.toHaveProperty("password");
    expect(JSON.stringify(fake.cells("_Users"))).not.toContain(NEW_PASSWORD);
    expect(await isAlive(current)).toBe(true);
    expect(await isAlive(old)).toBe(false);
    expect(await isAlive(other)).toBe(true);
    expect(await getEmailToken(db, reset, "reset")).toBeUndefined();
  });

  it("マスターキーで変えると、全セッションを失効させる", async () => {
    const session = await login(ALICE);
    await put(ALICE, { password: NEW_PASSWORD }, { ...master, ...session });
    expect(await isAlive(session)).toBe(false);
  });

  it.each([
    { password: NEW_PASSWORD },
    { email: "x@example.com" },
    { emailVerified: false },
  ])("%o がキャッシュに反映されなければ、古い行を使わない", async (changes) => {
    setSheetWriterDependencies({
      createClient: () => Promise.resolve(fake.client),
      afterWrite: () => Promise.reject(new Error("failed")),
    });
    vi.spyOn(console, "error").mockReturnValue();

    expect(await put(ALICE, changes, master)).toMatchObject({
      status: 200,
    });

    const cached = await db.select().from(cacheRows);
    expect(cached.map(({ objectId }) => objectId)).not.toContain(ALICE);
    expect(cached.map(({ objectId }) => objectId)).toContain(BOB);
  });

  it("書き込みに失敗したら、セッションを残す", async () => {
    const old = await login(ALICE);
    expect(
      await put(
        ALICE,
        { password: NEW_PASSWORD, username: "bob" },
        await login(ALICE),
      ),
    ).toMatchObject(failure(202));
    expect(await isAlive(old)).toBe(true);
  });
});

describe("メールアドレスの変更", () => {
  const address = "new@example.com";

  async function enableVerification() {
    await setConfig(db, env, "verify_user_emails", true);
    await setConfig(db, env, "public_url", "https://api.example.com/parse");
    return vi.spyOn(NoopEmailProvider.prototype, "send");
  }

  it("emailVerified を FALSE にし、新しいアドレスに確認メールを送る", async () => {
    const mail = await enableVerification();
    const old = await Promise.all(
      (["verify", "reset"] as const).map((kind) =>
        createEmailToken(db, {
          userObjectId: ALICE,
          kind,
          email: "alice@example.com",
        }),
      ),
    );

    const { status, body } = await put(
      ALICE,
      { email: address },
      await login(ALICE),
    );

    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["updatedAt"]);
    expect(rowOf(3)).toMatchObject({ email: address, emailVerified: false });
    expect(mail).toHaveBeenCalledOnce();
    expect(mail.mock.calls[0]?.[0].to).toBe(address);
    // 変更前のアドレスに届いたトークンは使えない
    const tokens = await db.select().from(emailTokens);
    expect(tokens).toMatchObject([
      { userObjectId: ALICE, kind: "verify", email: address },
    ]);
    expect(old).not.toContain(tokens[0]?.token);
  });

  it("同じアドレスなら、確認状況を変えずメールも送らない", async () => {
    const mail = await enableVerification();
    await put(ALICE, { email: "alice@example.com" }, await login(ALICE));
    expect(rowOf(3).emailVerified).toBe(true);
    expect(mail).not.toHaveBeenCalled();
  });

  it("同じアドレスを送っても、同時に変更された新しいアドレスを戻さない", async () => {
    // キャッシュに未反映の、別のリクエストによる変更
    fake.cells("_Users")[2]![COLUMNS.indexOf("email")] = address;
    await put(ALICE, { email: "alice@example.com" }, await login(ALICE));
    expect(rowOf(3)).toMatchObject({ email: address, emailVerified: true });
  });

  it("アドレスを指定して確認済みにすると、同時に変更された別のアドレスには付けない", async () => {
    const email = "alice@example.com";
    fake.cells("_Users")[2]![COLUMNS.indexOf("email")] = address;
    await put(ALICE, { email, emailVerified: true }, master);
    expect(rowOf(3)).toMatchObject({ email, emailVerified: true });
  });

  it("確認が無効なら、emailVerified を空欄にしてメールを送らない", async () => {
    const mail = vi.spyOn(NoopEmailProvider.prototype, "send");
    await put(ALICE, { email: address }, await login(ALICE));
    expect(rowOf(3)).toMatchObject({ email: address, emailVerified: "" });
    expect(mail).not.toHaveBeenCalled();
  });

  it.each([null, "", { __op: "Delete" }])(
    "email が %o なら削除し、メールを送らない",
    async (email) => {
      const mail = await enableVerification();
      expect(await put(ALICE, { email }, await login(ALICE))).toMatchObject({
        status: 200,
      });
      expect(rowOf(3)).toMatchObject({ email: "", emailVerified: "" });
      // 反映済みの行をキャッシュから除かない
      const cached = await db.select().from(cacheRows);
      expect(cached.map(({ objectId }) => objectId)).toContain(ALICE);
      expect(mail).not.toHaveBeenCalled();
    },
  );

  it("確認が必要なら、マスターキーで null を指定しても FALSE にする", async () => {
    const mail = await enableVerification();
    await put(ALICE, { email: address, emailVerified: null }, master);
    expect(rowOf(3)).toMatchObject({ email: address, emailVerified: false });
    expect(mail).toHaveBeenCalledOnce();
  });

  it("マスターキーで確認済みにしたアドレスには送らない", async () => {
    const mail = await enableVerification();
    await put(ALICE, { email: address, emailVerified: true }, master);
    expect(rowOf(3)).toMatchObject({ email: address, emailVerified: true });
    expect(mail).not.toHaveBeenCalled();
  });

  it("トークンを失効できなければ、何も書かない", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    await createEmailToken(db, {
      userObjectId: ALICE,
      kind: "verify",
      email: "alice@example.com",
    });
    await failDeletes("email_tokens", async () => {
      expect(
        await put(ALICE, { email: address }, await login(ALICE)),
      ).toMatchObject({ status: 500, body: { code: 1 } });
    });
    expectNothingWritten();
  });

  it("送信に失敗しても、更新は成功とする", async () => {
    const mail = await enableVerification();
    const log = vi.spyOn(console, "error").mockReturnValue();
    mail.mockRejectedValue(new Error("failed"));

    expect(
      await put(ALICE, { email: address }, await login(ALICE)),
    ).toMatchObject({ status: 200 });
    expect(rowOf(3).email).toBe(address);
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain(address);
  });
});

describe("DELETE /users/:objectId", () => {
  it("本人は削除でき、セッションとメールトークンも失効する", async () => {
    const current = await login(ALICE);
    const other = await login(BOB);
    await createEmailToken(db, { userObjectId: ALICE, kind: "reset" });

    expect(await del(ALICE, current)).toEqual({ status: 200, body: {} });

    expect(Object.values(rowOf(3)).every((cell) => cell === "")).toBe(true);
    expect(rowOf(4).username).toBe("bob");
    expect(await isAlive(current)).toBe(false);
    expect(await isAlive(other)).toBe(true);
    expect(await db.select().from(emailTokens)).toEqual([]);
    expect(await del(ALICE, master)).toMatchObject(NOT_FOUND);
  });

  it("セッションを失効できなければ、行を削除しない", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    const session = await login(ALICE);
    await failDeletes("sessions", async () => {
      expect(await del(ALICE, session)).toMatchObject({
        status: 500,
        body: { code: 1 },
      });
    });
    expectNothingWritten();
  });

  it("キャッシュに反映されなくても、キャッシュから行を除く", async () => {
    setSheetWriterDependencies({
      createClient: () => Promise.resolve(fake.client),
      afterWrite: () => Promise.reject(new Error("failed")),
    });
    vi.spyOn(console, "error").mockReturnValue();

    expect(await del(ALICE, master)).toEqual({ status: 200, body: {} });
    expect(await get(`/${ALICE}`, master)).toMatchObject(NOT_FOUND);
  });

  it("後始末に失敗しても、再送で残ったセッションと行を消せる", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    // キャッシュの行の削除だけを失敗させる
    await failDeletes("cache_rows", async () => {
      expect(await del(ALICE, master)).toMatchObject({ status: 500 });
    });
    for (let i = 0; i < 2; i += 1) {
      const session = await login(ALICE);
      expect(await del(ALICE, master)).toMatchObject(NOT_FOUND);
      expect(await isAlive(session)).toBe(false);
      expect(await get(`/${ALICE}`, master)).toMatchObject(NOT_FOUND);
    }
  });

  it("本人以外は、ユーザーの有無によらず 206", async () => {
    for (const headers of [{}, await login(BOB)]) {
      for (const objectId of [ALICE, "missing001"]) {
        expect(await del(objectId, headers)).toMatchObject(failure(206));
      }
    }
    expectNothingWritten();
  });

  it("本人でも削除権限が無ければ 101、マスターキーなら削除できる", async () => {
    const session = await login(CAROL);
    expect(await del(CAROL, session)).toMatchObject(NOT_FOUND);
    expectNothingWritten();
    expect(await isAlive(session)).toBe(true);

    expect(await del(CAROL, master)).toEqual({ status: 200, body: {} });
    expect(await isAlive(session)).toBe(false);
  });
});

it("OpenAPI に各ルートを載せる", () => {
  const { paths } = api.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "test", version: "0" },
  });
  expect(paths?.["/users"]).toHaveProperty("get");
  expect(JSON.stringify(paths?.["/users/{objectId}"]?.put)).toContain(
    '"enum":["Delete"]',
  );
  for (const method of ["get", "put", "delete"]) {
    expect(paths?.["/users/{objectId}"]).toHaveProperty(method);
  }
});
