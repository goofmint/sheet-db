import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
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
import { createAuth0Signer } from "../../test/auth0-tokens.ts";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { createApp } from "../app.ts";
import { getSession } from "../auth/index.ts";
import { ingestSheet } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs, sessions } from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { ensureDefaultSheets, readSheet } from "../sheets/index.ts";
import { signInWithAuth0 } from "../users/auth0.ts";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  MASTER_KEY,
};
const db = createDb(testEnv.DB);
const app = createApp();

const CLIENT_ID = "client-id";
const SUB = "auth0|user1";
const email = "alice@example.com";
const verified = { email, email_verified: true };

let signer: Awaited<ReturnType<typeof createAuth0Signer>>;
let fake: ReturnType<typeof fakeClient>;
let domain: string;

async function post(input: unknown, headers: Record<string, string> = {}) {
  const ctx = createExecutionContext();
  const res = await app.request(
    "/parse/users",
    {
      method: "POST",
      headers: {
        "X-Parse-Application-Id": APP_ID,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(input),
    },
    env,
    ctx,
  );
  const body: Record<string, unknown> = await res.json();
  await waitOnExecutionContext(ctx);
  return { status: res.status, body, location: res.headers.get("location") };
}

const idToken = (claims: object = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return signer.sign({
    iss: `https://${domain}/`,
    sub: SUB,
    aud: CLIENT_ID,
    iat: now,
    exp: now + 3600,
    ...claims,
  });
};
const authDataOf = async (claims?: object, id = SUB) => ({
  auth0: { id, id_token: await idToken(claims) },
});
const signIn = async (claims?: object, extra: object = {}) =>
  post({ authData: await authDataOf(claims), ...extra });

const rows = async () => (await readSheet(fake.client, "_Users")).rows;
const createdUser = async () => (await rows())[0]!.values;

beforeAll(async () => {
  signer = await createAuth0Signer("key-1");
});
beforeEach(async () => {
  for (const table of [cacheRows, cacheSheets, configs, sessions]) {
    await db.delete(table);
  }
  // 公開鍵のキャッシュは isolate で共有されるため、テストごとにドメインを変える
  domain = `${crypto.randomUUID()}.example.com`;
  vi.spyOn(globalThis, "fetch").mockImplementation((input) =>
    input === `https://${domain}/.well-known/jwks.json`
      ? Promise.resolve(Response.json({ keys: [signer.jwk] }))
      : Promise.reject(new Error("unexpected")),
  );
  await setConfig(db, env, "spreadsheet_id", "test-spreadsheet");
  await setConfig(db, env, "auth0_domain", domain);
  await setConfig(db, env, "auth0_client_id", CLIENT_ID);
  fake = fakeClient({ _Users: sheet() });
  await ensureDefaultSheets(fake.client);
  await ingestSheet(fake.client, db, "_Users", { ttlSeconds: 1800 });
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });
});
afterEach(() => {
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

describe("POST /users（authData.auth0）", () => {
  it("新しいユーザーを作成し、ID トークンは保存しない", async () => {
    const authData = await authDataOf(verified);
    const { status, body, location } = await post({
      authData,
      username: "ignored",
      password: "ignored",
      email: "ignored@example.com",
      nickname: "Al",
    });

    expect(status).toBe(201);
    const values = await createdUser();
    const { objectId, createdAt } = values as Record<string, string>;
    expect(body).toEqual({
      objectId,
      createdAt,
      username: SUB,
      sessionToken: expect.stringMatching(/^r:/) as string,
    });
    expect(location).toBe(`/parse/users/${objectId}`);
    expect(values).toMatchObject({
      username: SUB,
      email,
      emailVerified: true,
      authData: { auth0: { id: SUB } },
      nickname: "Al",
      _public_read: true,
      _public_update: false,
      _users_update: [objectId],
    });
    expect(values).not.toHaveProperty("_password_hash");
    const cells = JSON.stringify(fake.cells("_Users"));
    expect(cells).not.toContain("id_token");
    expect(cells).not.toContain(authData.auth0.id_token);
  });

  it("既存のユーザーなら 200 でログインし、行を変更しない", async () => {
    const { body: created } = await signIn(verified);
    const before = structuredClone(fake.cells("_Users"));

    const { status, body } = await signIn(
      { email: "changed@example.com", email_verified: true },
      { nickname: "ignored" },
    );

    expect(status).toBe(200);
    expect(body).toMatchObject({
      objectId: created.objectId,
      username: SUB,
      email,
      authData: { auth0: { id: SUB } },
    });
    expect(body.sessionToken).not.toBe(created.sessionToken);
    expect(await getSession(db, body.sessionToken as string)).toMatchObject({
      userObjectId: created.objectId,
    });
    expect(fake.cells("_Users")).toEqual(before);
  });

  it("途中で削除されたユーザーには、発行したセッションを残さない", async () => {
    await signIn();
    await db.delete(sessions);
    fake.cells("_Users").splice(2);
    await testEnv.DB.exec(
      "CREATE TRIGGER delete_user BEFORE INSERT ON sessions BEGIN DELETE FROM cache_rows; END",
    );
    try {
      await expect(
        signInWithAuth0(
          { db, env, getSheetsClient: () => fake.client, waitUntil: vi.fn() },
          env,
          await authDataOf(),
          { bodyAcl: undefined, fields: {} },
        ),
      ).rejects.toMatchObject({ code: 101 });
      expect(await db.select().from(sessions)).toEqual([]);
    } finally {
      await testEnv.DB.exec("DROP TRIGGER delete_user");
    }
  });

  it.each([
    ["未確認", { email, email_verified: false }],
    ["確認状況が不明", { email }],
    ["形式が不正", { email: "alice", email_verified: true }],
  ])("%sの email は保存せず、ログインも妨げない", async (_, claims) => {
    await setConfig(db, env, "verify_user_emails", true);

    const { status, body } = await signIn(claims);

    expect(status).toBe(201);
    expect(body.sessionToken).toMatch(/^r:/);
    const values = await createdUser();
    expect(values).not.toHaveProperty("email");
    expect(values).not.toHaveProperty("emailVerified");
  });

  it("同時のリクエストは同じユーザーになる", async () => {
    const results = await Promise.all([signIn(), signIn()]);

    expect(results.map(({ status }) => status).sort()).toEqual([200, 201]);
    expect(results[0].body.objectId).toBe(results[1].body.objectId);
    expect(await rows()).toHaveLength(1);
  });

  it("キャッシュに未反映のユーザーは、シートから探してログインする", async () => {
    const { body: created } = await signIn();
    await db.delete(cacheRows);

    const result = await signInWithAuth0(
      { db, env, getSheetsClient: () => fake.client, waitUntil: vi.fn() },
      env,
      await authDataOf(),
      { bodyAcl: undefined, fields: {} },
    );

    expect(result).toMatchObject({
      created: false,
      user: { objectId: created.objectId, username: SUB },
    });
    expect(await rows()).toHaveLength(1);
  });

  it("username を変えたユーザーがキャッシュに無くても、重複して作成しない", async () => {
    const { body: created } = await signIn();
    const header = fake.cells("_Users")[0]!;
    fake.cells("_Users")[2]![header.indexOf("username")] = "alice";
    await db.delete(cacheRows);

    expect(
      await signInWithAuth0(
        { db, env, getSheetsClient: () => fake.client, waitUntil: vi.fn() },
        env,
        await authDataOf(),
        { bodyAcl: undefined, fields: {} },
      ),
    ).toMatchObject({
      created: false,
      user: { objectId: created.objectId, username: "alice" },
    });
    expect(await rows()).toHaveLength(1);
  });

  it("同じ email の別のユーザーとは紐付けず、203 にする", async () => {
    await post({ username: "alice", password: crypto.randomUUID(), email });
    const context = {
      db,
      env,
      getSheetsClient: () => fake.client,
      waitUntil: vi.fn(),
    };

    await expect(
      signInWithAuth0(context, env, await authDataOf(verified), {
        bodyAcl: undefined,
        fields: {},
      }),
    ).rejects.toMatchObject({ code: 203 });
    expect(await rows()).toHaveLength(1);
  });

  it.each([
    ["異なる iss", { iss: "https://other.example.com/" }],
    ["異なる aud", { aud: "other" }],
    ["期限切れ", { iat: 0, exp: 1 }],
    ["id と異なる sub", { sub: "auth0|other" }],
  ])("%sのトークンは 101 とし、作成しない", async (_, claims) => {
    expect(await signIn(claims)).toMatchObject({
      status: 404,
      body: { code: 101 },
    });
    expect(await rows()).toEqual([]);
    expect(await db.select().from(sessions)).toEqual([]);
  });

  it.each([null, {}, { id: SUB }, { id: SUB, id_token: 1 }, "x"])(
    "auth0 が %j なら 101",
    async (auth0) => {
      expect((await post({ authData: { auth0 } })).body.code).toBe(101);
    },
  );

  it.each(["auth0_domain", "auth0_client_id"] as const)(
    "%s だけが設定されていれば 252",
    async (key) => {
      await db.delete(configs);
      await setConfig(
        db,
        env,
        key,
        key === "auth0_domain" ? domain : CLIENT_ID,
      );

      expect(await signIn()).toMatchObject({
        status: 400,
        body: { code: 252 },
      });
      expect(await rows()).toEqual([]);
    },
  );

  it("他のプロバイダーが含まれていれば 252", async () => {
    const authData = { ...(await authDataOf()), facebook: { id: "1" } };

    expect((await post({ authData })).body.code).toBe(252);
  });

  it("空の authData は指定なしとして扱う", async () => {
    expect((await post({ authData: {} })).body.code).toBe(200);
  });

  it("予約キーと emailVerified の指定は、通常のサインアップと同じく拒否する", async () => {
    expect((await signIn({}, { _password_hash: "x" })).body.code).toBe(105);
    expect((await signIn({}, { emailVerified: true })).body.code).toBe(119);
    expect(await rows()).toEqual([]);
  });

  it.each([true, false])(
    "マスターキー付きの emailVerified: %s も無視し、セッションを発行する",
    async (emailVerified) => {
      await setConfig(db, env, "verify_user_emails", true);

      const { status, body } = await post(
        { authData: await authDataOf(), emailVerified },
        { "X-Parse-Master-Key": MASTER_KEY },
      );

      expect(status).toBe(201);
      expect(body.sessionToken).toMatch(/^r:/);
      expect(await createdUser()).not.toHaveProperty("emailVerified");
    },
  );

  it("objectId はマスターキー付きの作成でだけ指定できる", async () => {
    const objectId = "customId01";
    expect((await signIn({}, { objectId })).body.code).toBe(105);
    expect(await rows()).toEqual([]);

    const { status, body } = await post(
      { authData: await authDataOf(), objectId },
      { "X-Parse-Master-Key": MASTER_KEY },
    );
    expect(status).toBe(201);
    expect(body.objectId).toBe(objectId);
  });

  it("公開鍵を取得できなければ 500 とし、トークンをログに出さない", async () => {
    vi.mocked(globalThis.fetch).mockRejectedValue(new Error("network"));
    const log = vi.spyOn(console, "error").mockReturnValue();
    const authData = await authDataOf();

    expect(await post({ authData })).toMatchObject({
      status: 500,
      body: { code: 1 },
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(
      authData.auth0.id_token,
    );
  });
});
