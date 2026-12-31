import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { createApp } from "../app.ts";
import {
  createSession,
  getSession,
  hashPassword,
  verifyPassword,
} from "../auth/index.ts";
import { getCachedSheet, getCacheRow, ingestSheet } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import {
  cacheRows,
  cacheSheets,
  configs,
  type EmailTokenKind,
  emailTokens,
  sessions,
} from "../db/schema.ts";
import { getSheetWriter, setSheetWriterDependencies } from "../do/index.ts";
import { NoopEmailProvider } from "../email/provider.ts";
import { createEmailToken, getEmailToken } from "../email/tokens.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";
import { ensureDefaultSheets, readSheet } from "../sheets/index.ts";
import { logsOf } from "../../test/logs.ts";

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

const ALICE = "alice00001";
const EMAIL = "alice@example.com";
const OLD_PASSWORD = crypto.randomUUID();
const NEW_PASSWORD = crypto.randomUUID();
const RESET = `/apps/${APP_ID}/request_password_reset`;
const VERIFY = `/apps/${APP_ID}/verify_email`;
const REQUESTS = ["/requestPasswordReset", "/verificationEmailRequest"];

let fake: ReturnType<typeof fakeClient>;
let send: ReturnType<typeof spyOnSend>;
const spyOnSend = () => vi.spyOn(NoopEmailProvider.prototype, "send");

/** 応答と、`waitUntil` に渡された処理の両方が終わるまで待つ。 */
async function request(path: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const res = await app.request(`/parse${path}`, init, env, ctx);
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, text, headers: res.headers };
}

async function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const { status, text } = await request(path, {
    method: "POST",
    headers: {
      "X-Parse-Application-Id": APP_ID,
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status, body: JSON.parse(text) as Record<string, unknown> };
}

const submit = (fields: Record<string, string>, path = RESET) =>
  request(path, { method: "POST", body: new URLSearchParams(fields) });

const issue = (kind: EmailTokenKind, userObjectId = ALICE) =>
  createEmailToken(db, { userObjectId, kind, email: EMAIL });

const alice = async () =>
  (await readSheet(fake.client, "_Users")).rows.find(
    ({ objectId }) => objectId === ALICE,
  )!.values;

const passwordIs = async (password: string) =>
  (await verifyPassword(password, (await alice())._password_hash as string)).ok;

/** 最後に送ったメールのリンクを、アプリ内のパスにして返す。 */
function sentLink() {
  const { text } = send.mock.lastCall![0];
  const prefix = "https://api.example.com/parse";
  const link = /^https:.*$/m.exec(text)![0];
  expect(link.startsWith(prefix)).toBe(true);
  return link.slice(prefix.length);
}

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
  send = spyOnSend();
  await setConfig(db, env, "spreadsheet_id", "test-spreadsheet");
  await setConfig(db, env, "public_url", "https://api.example.com/parse");
  await setConfig(db, env, "verify_user_emails", true);

  fake = fakeClient({ _Users: sheet() });
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });
  await ensureDefaultSheets(fake.client);
  await ingestSheet(fake.client, db, "_Users", { ttlSeconds: 1800 });
  const writer = await getSheetWriter(env);
  await writer.createRow(
    "_Users",
    {
      username: "alice",
      email: EMAIL,
      emailVerified: false,
      _password_hash: await hashPassword(OLD_PASSWORD),
    },
    { allowAddColumn: false, objectId: ALICE },
  );
});
afterEach(() => {
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

describe.each(REQUESTS)("POST %s", (path) => {
  it.each([[{}], [{ email: "" }], [{ email: null }]])(
    "email が無ければ 204: %j",
    async (body) => {
      expect(await post(path, body)).toMatchObject({
        status: 400,
        body: { code: 204 },
      });
    },
  );

  it("文字列でない email は 111、JSON 以外の本文は 415", async () => {
    expect(await post(path, { email: 1 })).toMatchObject({
      status: 400,
      body: { code: 111 },
    });
    expect(await post(path, {}, { "Content-Type": "text/csv" })).toMatchObject({
      status: 415,
      body: { code: 142 },
    });
  });

  it("App ID が無ければ 403", async () => {
    expect(
      await post(path, { email: EMAIL }, { "X-Parse-Application-Id": "" }),
    ).toMatchObject({ status: 403, body: { code: 119 } });
  });

  it("送信に失敗しても 200 を返し、宛先をログに出さない", async () => {
    send.mockRejectedValue(new Error(`rejected: ${EMAIL}`));
    const log = vi.spyOn(console, "error").mockReturnValue();

    expect(await post(path, { email: EMAIL })).toEqual({
      status: 200,
      body: {},
    });

    expect(logsOf(log)).toEqual([
      expect.objectContaining({
        event: "email_send_failed",
        errorName: "Error",
      }),
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(EMAIL);
  });
});

describe("POST /requestPasswordReset", () => {
  it("該当するユーザーがいなくても、いる場合と同じ応答を返す", async () => {
    const unknown = await post(REQUESTS[0]!, { email: "none@example.com" });
    expect(send).not.toHaveBeenCalled();
    expect(await db.select().from(emailTokens)).toEqual([]);

    expect(await post(REQUESTS[0]!, { email: EMAIL })).toEqual(unknown);
    expect(unknown).toEqual({ status: 200, body: {} });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].to).toBe(EMAIL);
  });

  it("マスターキー付きなら、該当するユーザーがいないことを 205 で知らせる", async () => {
    const master = { "X-Parse-Master-Key": MASTER_KEY };

    expect(
      await post(REQUESTS[0]!, { email: "none@example.com" }, master),
    ).toMatchObject({ status: 400, body: { code: 205 } });
    expect(await post(REQUESTS[0]!, { email: EMAIL }, master)).toEqual({
      status: 200,
      body: {},
    });
  });
});

describe("POST /verificationEmailRequest", () => {
  it("該当するユーザーがいなければ 205", async () => {
    expect(
      await post(REQUESTS[1]!, { email: "none@example.com" }),
    ).toMatchObject({ status: 400, body: { code: 205 } });
  });

  it("確認済みなら、送らずに 200 を返す", async () => {
    const writer = await getSheetWriter(env);
    await writer.updateRow(
      "_Users",
      ALICE,
      { emailVerified: true },
      { allowAddColumn: false },
    );

    expect(await post(REQUESTS[1]!, { email: EMAIL })).toEqual({
      status: 200,
      body: {},
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("設定が無効なら、登録の有無によらず 119", async () => {
    await setConfig(db, env, "verify_user_emails", false);

    for (const email of [EMAIL, "none@example.com"]) {
      expect(await post(REQUESTS[1]!, { email })).toMatchObject({
        status: 400,
        body: { code: 119 },
      });
    }
    expect(send).not.toHaveBeenCalled();
  });
});

describe("パスワードの再設定", () => {
  it("メールのリンクからパスワードを変更し、全セッションを失効させる", async () => {
    const session = { userObjectId: ALICE, ttlSeconds: 3600 };
    const mine = await createSession(db, session);
    const others = await createSession(db, {
      ...session,
      userObjectId: "bob0000001",
    });
    await post("/requestPasswordReset", { email: EMAIL });

    const link = sentLink();
    const form = await request(link);
    expect(form.status).toBe(200);
    expect(form.headers.get("content-type")).toContain("text/html");
    const token = /name="token" value="([^"]+)"/.exec(form.text)![1]!;
    expect(link).toBe(`${RESET}?token=${token}`);

    const result = await submit({ token, new_password: NEW_PASSWORD });

    expect(result.status).toBe(200);
    expect(result.text).toContain("パスワードを変更しました");
    expect(await passwordIs(NEW_PASSWORD)).toBe(true);
    expect(await getSession(db, mine.token)).toBeUndefined();
    expect(await getSession(db, others.token)).toBeDefined();
    expect(
      await post("/login", { username: "alice", password: OLD_PASSWORD }),
    ).toMatchObject({ body: { code: 101 } });
    // 使用済みのリンクは使えない
    expect((await request(link)).status).toBe(410);
    expect((await submit({ token, new_password: OLD_PASSWORD })).status).toBe(
      410,
    );
    expect(await passwordIs(NEW_PASSWORD)).toBe(true);
  });

  it("変更前のアドレスに送ったリンクでは、パスワードを変えられない", async () => {
    const token = await issue("reset");
    const writer = await getSheetWriter(env);
    await writer.updateRow(
      "_Users",
      ALICE,
      { email: "new@example.com" },
      { allowAddColumn: false },
    );

    expect((await submit({ token, new_password: NEW_PASSWORD })).status).toBe(
      410,
    );
    expect(await passwordIs(OLD_PASSWORD)).toBe(true);
  });

  it("短いパスワードはトークンを消費せずに拒否し、フォームを再表示する", async () => {
    const token = await issue("reset");

    const { status, text } = await submit({ token, new_password: "1234567" });

    expect(status).toBe(400);
    expect(text).toContain('role="alert"');
    expect(text).toContain(token);
    expect(text).not.toContain("1234567");
    expect(await getEmailToken(db, token, "reset")).toBeDefined();
    expect(await passwordIs(OLD_PASSWORD)).toBe(true);
  });

  it("同時に送信しても、成功するのは 1 回だけ", async () => {
    const token = await issue("reset");
    const fields = { token, new_password: NEW_PASSWORD };

    const results = await Promise.all([submit(fields), submit(fields)]);

    expect(results.map(({ status }) => status).sort()).toEqual([200, 410]);
  });

  it.each([
    ["ある", true],
    ["無い", false],
  ])(
    "キャッシュに行が%s状態で反映に失敗しても、進行中の再取得を含めて古いハッシュを残さない",
    async (_, cached) => {
      if (!cached) await db.delete(cacheRows);
      // 準備の書き込みの時刻で競合と判定されないようにする
      await db.update(cacheSheets).set({ lastWriteAt: null });
      vi.spyOn(console, "error").mockReturnValue();
      setSheetWriterDependencies({
        createClient: () => Promise.resolve(fake.client),
        afterWrite: () => Promise.reject(new Error("D1")),
      });

      // 変更前の内容を読み込んだ再取得が、変更の後に完了する
      const values = await fake.client.getSheetValues("_Users");
      const reset = Promise.withResolvers<undefined>();
      const refresh = ingestSheet(
        { getSheetValues: () => reset.promise.then(() => values) },
        db,
        "_Users",
        { ttlSeconds: 1800 },
      );

      const { status } = await submit({
        token: await issue("reset"),
        new_password: NEW_PASSWORD,
      });
      reset.resolve(undefined);
      expect((await refresh).replaced).toBe(false);

      expect(status).toBe(200);
      expect(await passwordIs(NEW_PASSWORD)).toBe(true);
      expect(await getCacheRow(db, "_Users", ALICE)).toBeUndefined();
      // 次の読み取りでシートから取得し直す
      expect((await getCachedSheet(db, "_Users"))?.expiresAt).toBe(0);
      await ingestSheet(fake.client, db, "_Users", {
        ttlSeconds: 1800,
        now: () => new Date(Date.now() + 1000),
      });
      expect(
        await post("/login", { username: "alice", password: OLD_PASSWORD }),
      ).toMatchObject({ body: { code: 101 } });
    },
  );

  it("別の取得が新しいハッシュを保存していても、変更前に始まった取得は取り消す", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    await db.update(cacheSheets).set({ lastWriteAt: null });
    const values = await fake.client.getSheetValues("_Users");
    const reset = Promise.withResolvers<undefined>();
    const oldFetch = ingestSheet(
      { getSheetValues: () => reset.promise.then(() => values) },
      db,
      "_Users",
      { ttlSeconds: 1800 },
    );
    setSheetWriterDependencies({
      createClient: () => Promise.resolve(fake.client),
      afterWrite: async () => {
        await ingestSheet(fake.client, db, "_Users", { ttlSeconds: 1800 });
        throw new Error("D1");
      },
    });

    await submit({ token: await issue("reset"), new_password: NEW_PASSWORD });
    reset.resolve(undefined);

    expect((await oldFetch).replaced).toBe(false);
    expect((await getCacheRow(db, "_Users", ALICE))?.data._password_hash).toBe(
      (await alice())._password_hash,
    );
  });

  it("シートが未取得で読み込みにも失敗したら、何も変えずに 500 を返す", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    await db.delete(cacheRows);
    await db.delete(cacheSheets);
    const token = await issue("reset");

    expect((await submit({ token, new_password: NEW_PASSWORD })).status).toBe(
      500,
    );

    expect(await getEmailToken(db, token, "reset")).toBeDefined();
    expect(await passwordIs(OLD_PASSWORD)).toBe(true);
  });

  it("セッションを失効できなければ、パスワードを変えず、同じリンクでやり直せる", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    const session = await createSession(db, {
      userObjectId: ALICE,
      ttlSeconds: 3600,
    });
    const fields = {
      token: await issue("reset"),
      new_password: NEW_PASSWORD,
    };
    await testEnv.DB.exec(
      "CREATE TRIGGER fail_revoke BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'failed'); END",
    );
    try {
      expect((await submit(fields)).status).toBe(500);
    } finally {
      await testEnv.DB.exec("DROP TRIGGER fail_revoke");
    }
    expect(await passwordIs(OLD_PASSWORD)).toBe(true);

    expect((await submit(fields)).status).toBe(200);
    expect(await passwordIs(NEW_PASSWORD)).toBe(true);
    expect(await getSession(db, session.token)).toBeUndefined();
  });

  it("変更の途中に作られたセッションも失効させる", async () => {
    const write = fake.client.batchUpdateValues.getMockImplementation()!;
    let token = "";
    fake.client.batchUpdateValues.mockImplementationOnce(async (data) => {
      const session = { userObjectId: ALICE, ttlSeconds: 3600 };
      ({ token } = await createSession(db, session));
      return write(data);
    });

    await submit({ token: await issue("reset"), new_password: NEW_PASSWORD });

    expect(token).not.toBe("");
    expect(await getSession(db, token)).toBeUndefined();
  });

  it("パスワードの項目が無ければ 400 の HTML を返す", async () => {
    const { status, text } = await submit({ token: await issue("reset") });

    expect(status).toBe(400);
    expect(text).toContain("<!doctype html>");
  });
});

describe("メールアドレスの確認", () => {
  it("再送したメールのリンクで確認済みにし、ログインできるようにする", async () => {
    const credentials = { username: "alice", password: OLD_PASSWORD };
    expect(await post("/login", credentials)).toMatchObject({
      body: { code: 205 },
    });
    expect(await post("/verificationEmailRequest", { email: EMAIL })).toEqual({
      status: 200,
      body: {},
    });

    const link = sentLink();
    expect(link.startsWith(`${VERIFY}?token=`)).toBe(true);
    const { status, text } = await request(link);

    expect(status).toBe(200);
    expect(text).toContain("メールアドレスを確認しました");
    expect((await alice()).emailVerified).toBe(true);
    expect((await post("/login", credentials)).status).toBe(200);
    expect((await request(link)).status).toBe(410);
  });

  it("キャッシュへの反映に失敗しても、未確認の状態を残さない", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    setSheetWriterDependencies({
      createClient: () => Promise.resolve(fake.client),
      afterWrite: () => Promise.reject(new Error("D1")),
    });

    const link = `${VERIFY}?token=${await issue("verify")}`;
    expect((await request(link)).status).toBe(200);

    expect(await getCacheRow(db, "_Users", ALICE)).toBeUndefined();
    expect((await getCachedSheet(db, "_Users"))?.expiresAt).toBe(0);
  });

  it("設定を無効にした後も、送信済みのリンクは使える", async () => {
    const token = await issue("verify");
    await setConfig(db, env, "verify_user_emails", false);

    expect((await request(`${VERIFY}?token=${token}`)).status).toBe(200);
    expect((await alice()).emailVerified).toBe(true);
  });
});

describe("メールアドレスを変更した後の確認リンク", () => {
  const NEW_EMAIL = "new@example.com";
  const changeEmail = async () => {
    const writer = await getSheetWriter(env);
    await writer.updateRow(
      "_Users",
      ALICE,
      { email: NEW_EMAIL },
      { allowAddColumn: false },
    );
  };

  it("変更前のアドレスに送ったリンクは 410、変更後のものは有効", async () => {
    await post("/verificationEmailRequest", { email: EMAIL });
    const oldLink = sentLink();
    await changeEmail();

    expect((await request(oldLink)).status).toBe(410);
    expect((await alice()).emailVerified).toBe(false);

    await post("/verificationEmailRequest", { email: NEW_EMAIL });
    expect((await request(sentLink())).status).toBe(200);
    expect((await alice()).emailVerified).toBe(true);
  });

  it("キャッシュに未反映のシートの編集も検出する", async () => {
    const token = await issue("verify");
    const cells = fake.cells("_Users");
    cells[2]![cells[0]!.indexOf("email")] = NEW_EMAIL;

    expect((await request(`${VERIFY}?token=${token}`)).status).toBe(410);
    expect((await alice()).emailVerified).toBe(false);
  });

  it("宛先の記録が無いトークンは 410", async () => {
    const token = await issue("verify");
    await db.update(emailTokens).set({ email: null });

    expect((await request(`${VERIFY}?token=${token}`)).status).toBe(410);
    expect((await alice()).emailVerified).toBe(false);
  });
});

describe("リンク先のページ", () => {
  const open: Record<
    string,
    { kind: EmailTokenKind; run: (token: string, appId?: string) => unknown }
  > = {
    フォームの表示: {
      kind: "reset",
      run: (token, appId = APP_ID) =>
        request(`/apps/${appId}/request_password_reset?token=${token}`),
    },
    フォームの送信: {
      kind: "reset",
      run: (token, appId = APP_ID) =>
        submit(
          { token, new_password: NEW_PASSWORD },
          `/apps/${appId}/request_password_reset`,
        ),
    },
    メールの確認: {
      kind: "verify",
      run: (token, appId = APP_ID) =>
        request(`/apps/${appId}/verify_email?token=${token}`),
    },
  };

  it.each(Object.entries(open))(
    "%sは、無効なトークンと App ID を 410 で拒否する",
    async (_, { kind, run }) => {
      const other = kind === "reset" ? "verify" : "reset";
      const expired = await issue(kind);
      await db
        .update(emailTokens)
        .set({ expiresAt: 1 })
        .where(eq(emailTokens.token, expired));
      const before = await alice();

      const responses = [
        await run(""),
        await run(encodeURIComponent('"><script>alert(1)</script>')),
        await run(expired),
        await run(await issue(other)),
        await run(await issue(kind), "wrong-app"),
      ] as Awaited<ReturnType<typeof request>>[];

      for (const { status, text } of responses) {
        expect(status).toBe(410);
        expect(text).toContain("リンクが無効です");
        expect(text).not.toContain("<script>");
      }
      expect(await alice()).toEqual(before);
    },
  );

  it("token が無ければ 410", async () => {
    expect((await request(RESET)).status).toBe(410);
    expect((await request(VERIFY)).status).toBe(410);
    expect((await submit({ new_password: NEW_PASSWORD })).status).toBe(410);
  });

  it("削除されたユーザーのトークンは 410", async () => {
    const reset = await issue("reset", "deleted001");
    const verify = await issue("verify", "deleted001");

    expect(
      (await submit({ token: reset, new_password: NEW_PASSWORD })).status,
    ).toBe(410);
    expect((await request(`${VERIFY}?token=${verify}`)).status).toBe(410);
  });

  it("書き込みに失敗したら、詳細を出さずに 500 の HTML を返す", async () => {
    vi.spyOn(console, "error").mockReturnValue();
    fake.client.batchUpdateValues.mockRejectedValue(new Error("secret"));

    const { status, text, headers } = await request(
      `${VERIFY}?token=${await issue("verify")}`,
    );

    expect(status).toBe(500);
    expect(text).toContain("<!doctype html>");
    expect(text).not.toContain("secret");
    expect(headers.get("cache-control")).toBe("no-store");
  });

  it("スクリプトの実行、キャッシュ、リファラーの送信を禁止する", async () => {
    const { headers } = await request(`${RESET}?token=${await issue("reset")}`);

    expect(headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("referrer-policy")).toBe("no-referrer");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("OpenAPI の定義に含まれる", () => {
    const { paths } = api.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "test", version: "0" },
    });

    expect(Object.keys(paths ?? {})).toEqual(
      expect.arrayContaining([
        ...REQUESTS,
        "/apps/{appId}/request_password_reset",
        "/apps/{appId}/verify_email",
      ]),
    );
  });
});
