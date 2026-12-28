import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { createApp } from "../app.ts";
import { getSession, verifyPassword } from "../auth/index.ts";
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
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";
import { ensureDefaultSheets, readSheet } from "../sheets/index.ts";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  MASTER_KEY,
};
const db = createDb(testEnv.DB);
const api = createParseApi();
const app = createApp({ parseApi: api });

const PASSWORD = crypto.randomUUID();
const alice = { username: "alice", password: PASSWORD };
const email = "alice@example.com";
const master = { "X-Parse-Master-Key": MASTER_KEY };

let fake: ReturnType<typeof fakeClient>;

/** 応答と、`waitUntil` に渡された処理の両方が終わるまで待つ。 */
async function signUp(input: unknown, headers: Record<string, string> = {}) {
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

const rows = async () => (await readSheet(fake.client, "_Users")).rows;
const createdUser = async () => (await rows())[0]!.values;
/** シートの現在の内容をキャッシュに反映する。 */
const cacheUsers = () =>
  ingestSheet(fake.client, db, "_Users", { ttlSeconds: 1800 });

beforeEach(async () => {
  for (const table of [
    cacheRows,
    cacheSheets,
    configs,
    sessions,
    emailTokens,
  ]) {
    await db.delete(table);
  }
  // 実際の Google API を呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  vi.spyOn(console, "warn").mockReturnValue();
  await setConfig(db, env, "spreadsheet_id", "test-spreadsheet");
  fake = fakeClient({ _Users: sheet() });
  await ensureDefaultSheets(fake.client);
  await cacheUsers();
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });
});
afterEach(() => {
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

describe("POST /users", () => {
  it("ユーザーを作成し、セッションを発行する", async () => {
    const { status, body, location } = await signUp({
      ...alice,
      email,
      nickname: "Al",
    });

    expect(status).toBe(201);
    const values = await createdUser();
    const { objectId, createdAt } = values as Record<string, string>;
    expect(body).toEqual({
      objectId,
      createdAt,
      sessionToken: expect.stringMatching(/^r:/) as string,
    });
    expect(location).toBe(`/parse/users/${objectId}`);
    expect(await getSession(db, body.sessionToken as string)).toMatchObject({
      userObjectId: objectId,
    });
    expect(values).toMatchObject({
      username: "alice",
      email,
      nickname: "Al",
      _public_read: true,
      _public_update: false,
      _public_delete: false,
      _users_read: [objectId],
      _users_update: [objectId],
      _users_delete: [objectId],
    });
  });

  it("パスワードはハッシュだけを保存する", async () => {
    await signUp(alice);

    const { _password_hash: hash } = await createdUser();
    expect(await verifyPassword(PASSWORD, hash as string)).toMatchObject({
      ok: true,
    });
    expect(JSON.stringify(fake.cells("_Users"))).not.toContain(PASSWORD);
  });

  it("マスターキーがあれば、指定された objectId で作成する", async () => {
    const input = { ...alice, objectId: "custom0001" };

    const { status, body, location } = await signUp(input, master);

    expect(status).toBe(201);
    expect(body.objectId).toBe("custom0001");
    expect(location).toBe("/parse/users/custom0001");
    expect(await createdUser()).toMatchObject({
      objectId: "custom0001",
      _users_update: ["custom0001"],
    });
    expect(await getSession(db, body.sessionToken as string)).toMatchObject({
      userObjectId: "custom0001",
    });

    for (const [objectId, code] of [
      ["custom0001", 142],
      ["short", 142],
      [1, 111],
    ]) {
      expect(
        await signUp({ ...alice, username: "bob", objectId }, master),
      ).toMatchObject({ status: 400, body: { code } });
    }
    expect(await rows()).toHaveLength(1);
  });

  it("送られた ACL に本人の権限を加える", async () => {
    const { body } = await signUp({
      ...alice,
      ACL: { "role:admin": { read: true } },
    });

    expect(await createdUser()).toMatchObject({
      _public_read: false,
      _users_read: [body.objectId],
      _users_update: [body.objectId],
      _groups_read: ["admin"],
      _groups_update: [],
    });
  });

  it.each([
    ["username が無い", { password: PASSWORD }, 200],
    ["username が空", { ...alice, username: "" }, 200],
    ["password が無い", { username: "alice" }, 201],
    ["password が空", { ...alice, password: "" }, 201],
    ["文字列でない username", { ...alice, username: 1 }, 111],
    ["不正な email", { ...alice, email: "alice" }, 125],
    ["予約キー", { ...alice, _password_hash: "x" }, 105],
    ["ACL カラム", { ...alice, _public_update: true }, 105],
    ["マスターキーなしの objectId", { ...alice, objectId: "custom0001" }, 105],
    ["authData", { authData: { auth0: { id: "sub" } } }, 252],
    ["emailVerified: true", { ...alice, emailVerified: true }, 119],
    ["emailVerified: false", { ...alice, emailVerified: false }, 119],
    ["不正な ACL", { ...alice, ACL: { bad: { read: true } } }, 142],
    ["オブジェクトでない本文", [], 111],
  ])("%sなら作成せずにエラーにする", async (_, input, code) => {
    const { status, body } = await signUp(input);

    expect(status).toBe(400);
    expect(body.code).toBe(code);
    expect(await rows()).toEqual([]);
    expect(await db.select().from(sessions)).toEqual([]);
  });

  it("空の email は指定なしとして扱い、重複とみなさない", async () => {
    for (const [i, value] of ["", null, ""].entries()) {
      const { status } = await signUp({
        ...alice,
        username: `user${i}`,
        email: value,
      });
      expect(status).toBe(201);
    }
    for (const { values } of await rows()) {
      expect(values).not.toHaveProperty("email");
    }
  });

  it.each([
    ["キャッシュにある", true],
    ["キャッシュに未反映の", false],
  ])("%s username / email との重複は 202 / 203", async (_, cached) => {
    await signUp({ ...alice, email });
    // 書き込んだ行は、Durable Object がキャッシュに反映している
    if (!cached) await db.delete(cacheRows);
    const reads = fake.client.getSheetValues.mock.calls.length;

    expect(await signUp({ ...alice, email: "b@example.com" })).toMatchObject({
      status: 400,
      body: { code: 202 },
    });
    expect(await signUp({ ...alice, username: "bob", email })).toMatchObject({
      status: 400,
      body: { code: 203 },
    });
    // キャッシュで分かる重複では、シートを読まない
    expect(fake.client.getSheetValues.mock.calls.length - reads).toBe(
      cached ? 0 : 2,
    );
    expect(await rows()).toHaveLength(1);
  });

  it("同じ username の同時のサインアップは 1 件だけ成功する", async () => {
    const results = await Promise.all([signUp(alice), signUp(alice)]);

    expect(results.map(({ status }) => status).sort()).toEqual([201, 400]);
    expect(await rows()).toHaveLength(1);
  });

  it("カラムの追加が禁止されていれば、未知のフィールドを 119 で拒否する", async () => {
    await setConfig(db, env, "allow_add_column_via_api", false);

    expect(await signUp({ ...alice, nickname: "Al" })).toMatchObject({
      status: 400,
      body: { code: 119 },
    });
    expect((await signUp(alice)).status).toBe(201);
  });

  it("App ID が無ければ 403", async () => {
    expect(await signUp(alice, { "X-Parse-Application-Id": "" })).toMatchObject(
      { status: 403, body: { code: 119 } },
    );
  });

  it("OpenAPI の定義に含まれる", () => {
    const { paths } = api.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "test", version: "0" },
    });

    expect(Object.keys(paths?.["/users"]?.post?.responses ?? {})).toEqual([
      "200",
      "201",
      "400",
      "403",
      "404",
      "415",
      "429",
      "500",
    ]);
  });
});

describe("メールの確認", () => {
  const enable = async () => {
    await setConfig(db, env, "verify_user_emails", true);
    await setConfig(db, env, "public_url", "https://api.example.com/parse");
  };
  const spyOnSend = () => vi.spyOn(NoopEmailProvider.prototype, "send");

  it("有効なら未確認として作成し、セッションを発行せずに確認メールを送る", async () => {
    await enable();
    const send = spyOnSend();

    const { status, body } = await signUp({ ...alice, email });

    expect(status).toBe(201);
    const { objectId, createdAt, emailVerified } = await createdUser();
    expect(emailVerified).toBe(false);
    expect(body).toEqual({ objectId, createdAt });
    expect(await db.select().from(sessions)).toEqual([]);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].to).toBe(email);
    const [token] = await db.select().from(emailTokens);
    expect(token).toMatchObject({
      userObjectId: body.objectId,
      kind: "verify",
      email,
    });
    expect(send.mock.calls[0]![0].text).toContain(token!.token);
  });

  it.each([
    ["設定が無効", false, { email }],
    ["email が無い", true, {}],
  ])(
    "%sなら emailVerified を空欄にし、送らずにセッションを発行する",
    async (_, on, extra) => {
      if (on) await enable();
      const send = spyOnSend();

      const { status, body } = await signUp({ ...alice, ...extra });

      expect(status).toBe(201);
      expect(body.sessionToken).toMatch(/^r:/);

      expect(await createdUser()).not.toHaveProperty("emailVerified");
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("マスターキーで確認済みとして作成すれば送らない", async () => {
    await enable();
    const send = spyOnSend();

    const { status, body } = await signUp(
      { ...alice, email, emailVerified: true },
      master,
    );

    expect(status).toBe(201);
    expect(body.sessionToken).toMatch(/^r:/);
    expect((await createdUser()).emailVerified).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["有効なら発行しない", true],
    ["無効なら発行する", false],
  ])(
    "マスターキーで email の無い未確認のユーザーを作ると、設定が%s",
    async (_, on) => {
      if (on) await enable();
      const send = spyOnSend();

      const { status, body } = await signUp(
        { ...alice, emailVerified: false },
        master,
      );

      expect(status).toBe(201);
      expect("sessionToken" in body).toBe(!on);
      expect(await db.select().from(sessions)).toHaveLength(on ? 0 : 1);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([{ __op: "Delete" }, "true"])(
    "マスターキーでも、真偽値でない emailVerified %j は 111",
    async (emailVerified) => {
      await enable();
      const send = spyOnSend();

      expect(
        await signUp({ ...alice, email, emailVerified }, master),
      ).toMatchObject({ status: 400, body: { code: 111 } });
      expect(await rows()).toEqual([]);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["マスターキーあり", master],
    ["マスターキーなし", {}],
  ])("%sの emailVerified: null は指定なしとして扱う", async (_, headers) => {
    await enable();
    const send = spyOnSend();

    const { status, body } = await signUp(
      { ...alice, email, emailVerified: null },
      headers,
    );

    expect(status).toBe(201);
    expect(body).not.toHaveProperty("sessionToken");
    expect((await createdUser()).emailVerified).toBe(false);
    expect(send).toHaveBeenCalledOnce();
  });

  it("送信に失敗してもサインアップは成功し、宛先をログに出さない", async () => {
    await enable();
    spyOnSend().mockRejectedValue(new Error(`rejected: ${email}`));
    const log = vi.spyOn(console, "error").mockReturnValue();

    expect((await signUp({ ...alice, email })).status).toBe(201);

    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain(email);
  });
});
