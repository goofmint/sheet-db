import { env as testEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { createSession, revokeSession } from "../auth/index.ts";
import { createDb } from "../db/index.ts";
import { sessions } from "../db/schema.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";
import { requireSession, resolveSession } from "./session.ts";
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
const UNKNOWN_TOKEN = `r:${"A".repeat(43)}`;

const api = createParseApi();
api.get("/optional", async (c) => {
  const session = await resolveSession(c);
  return c.json({
    user: session?.userObjectId ?? null,
    stored: c.var.session?.userObjectId ?? null,
  });
});
api.get("/required", async (c) => {
  const session = await requireSession(c);
  return c.json({
    user: session?.userObjectId ?? null,
    stored: c.var.session?.userObjectId ?? null,
  });
});
api.get("/twice", async (c) => {
  const first = await resolveSession(c);
  // 2 回目が D1 を参照すれば 209 になる
  await db.delete(sessions);
  return c.json({ same: (await requireSession(c)) === first });
});
const app = createApp({ parseApi: api });

async function get(path: string, headers: Record<string, string> = {}) {
  const res = await app.request(
    `/parse${path}`,
    { headers: { "X-Parse-Application-Id": APP_ID, ...headers } },
    env,
  );
  return { status: res.status, body: await res.json() };
}

const issue = (ttlSeconds = 60) =>
  createSession(db, { userObjectId: "user000001", ttlSeconds });
const withToken = (token: string) => ({ "X-Parse-Session-Token": token });

beforeEach(async () => {
  await db.delete(sessions);
});

describe.each(["/optional", "/required"])("%s", (path) => {
  it("有効なセッションを返し、c.var.session に設定する", async () => {
    const { token } = await issue();

    expect(await get(path, withToken(token))).toEqual({
      status: 200,
      body: { user: "user000001", stored: "user000001" },
    });
  });

  it.each([UNKNOWN_TOKEN, "invalid"])("無効なトークン %s は 209", async (t) => {
    expect(await get(path, withToken(t))).toMatchObject({
      status: 400,
      body: { code: 209 },
    });
  });

  it("期限切れと失効済みのトークンは 209", async () => {
    const expired = await issue(0);
    const revoked = await issue();
    await revokeSession(db, revoked.token);

    for (const { token } of [expired, revoked]) {
      expect(await get(path, withToken(token))).toMatchObject({
        status: 400,
        body: { code: 209 },
      });
    }
  });

  it("マスターキーがあればセッションを要求も検証もしない", async () => {
    const master = { "X-Parse-Master-Key": MASTER_KEY };
    const anonymous = { status: 200, body: { user: null, stored: null } };

    expect(await get(path, master)).toEqual(anonymous);
    expect(await get(path, { ...master, ...withToken(UNKNOWN_TOKEN) })).toEqual(
      anonymous,
    );
  });
});

describe("トークンなし", () => {
  it("resolveSession は匿名として扱う", async () => {
    expect(await get("/optional")).toEqual({
      status: 200,
      body: { user: null, stored: null },
    });
  });

  it("requireSession は 206", async () => {
    expect(await get("/required")).toMatchObject({
      status: 400,
      body: { code: 206 },
    });
  });

  it("不正なマスターキーではセッションを省略できない", async () => {
    expect(
      await get("/required", { "X-Parse-Master-Key": crypto.randomUUID() }),
    ).toMatchObject({ status: 403, body: { code: 119 } });
  });
});

it("同じリクエストでは検証結果を再利用する", async () => {
  const { token } = await issue();

  expect(await get("/twice", withToken(token))).toEqual({
    status: 200,
    body: { same: true },
  });
});

it("D1 の失敗は 209 ではなく内部エラーにし、トークンをログに出さない", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const failing = {
    prepare: (query: string) => {
      if (query.includes("sessions")) throw new Error(UNKNOWN_TOKEN);
      return testEnv.DB.prepare(query);
    },
  } as D1Database;

  const res = await app.request(
    "/parse/required",
    {
      headers: {
        "X-Parse-Application-Id": APP_ID,
        ...withToken(UNKNOWN_TOKEN),
      },
    },
    { ...env, DB: failing },
  );

  expect(res.status).toBe(500);
  expect(await res.text()).not.toContain(UNKNOWN_TOKEN);
  expect(logsOf(logged)).toEqual([
    {
      level: "error",
      event: "internal_error",
      requestId: res.headers.get("X-Request-Id"),
      errorName: "SessionStoreError",
    },
  ]);
  logged.mockRestore();
});
