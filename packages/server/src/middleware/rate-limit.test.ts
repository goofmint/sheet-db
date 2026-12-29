import { env as testEnv } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { createSession } from "../auth/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { sessions } from "../db/schema.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";
import { requireSession } from "./session.ts";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const db = createDb(testEnv.DB);
const IP = "192.0.2.1";

const issue = async (ttlSeconds = 60) =>
  (await createSession(db, { userObjectId: "user000001", ttlSeconds })).token;
/** 形式は正しいが、発行していないトークン。 */
const unknownToken = (char: string) => `r:${char.repeat(43)}`;

const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  MASTER_KEY,
};

/** 同じキーの呼び出しを `max` 回まで許可する、偽のバインディング。 */
function fakeLimiter(max: number) {
  const counts = new Map<string, number>();
  const limit = vi.fn<RateLimit["limit"]>(({ key }) => {
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return Promise.resolve({ success: count <= max });
  });
  return { limit };
}

function setup(limiter?: RateLimit) {
  const handler = vi.fn();
  const api = createParseApi();
  api.all("/ping", (c) => {
    handler();
    return c.json({ ok: true });
  });
  const app = createApp({ parseApi: api });
  const bindings = { ...env, ...(limiter && { RATE_LIMITER: limiter }) };
  const send = async (
    headers: Record<string, string> = {},
    { path = "/parse/ping", ...init }: RequestInit & { path?: string } = {},
  ) =>
    app.request(
      path,
      {
        ...init,
        headers: {
          "X-Parse-Application-Id": APP_ID,
          "CF-Connecting-IP": IP,
          ...headers,
        },
      },
      bindings,
    );
  return { send, handler };
}

afterEach(async () => {
  await testEnv.DB.exec("DELETE FROM configs");
  await db.delete(sessions);
});

describe("超過時の応答", () => {
  it("上限までは通し、超えたらルートを実行せずに 429 / 155 を返す", async () => {
    const { send, handler } = setup(fakeLimiter(2));
    expect((await send()).status).toBe(200);
    const allowed = await send();
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("retry-after")).toBeNull();

    const res = await send();
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ code: 155, error: "Too many requests" });
    expect(res.headers.get("retry-after")).toBe("60");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-expose-headers")).toBe(
      "Retry-After",
    );
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

describe("キー", () => {
  it("有効なセッションはトークンを使う", async () => {
    const token = await issue();
    const limiter = fakeLimiter(1);
    await setup(limiter).send({ "X-Parse-Session-Token": token });
    expect(limiter.limit.mock.calls).toEqual([[{ key: `s:${token}` }]]);
  });

  it("本文の _SessionToken も使う", async () => {
    const token = await issue();
    const limiter = fakeLimiter(1);
    await setup(limiter).send(
      { "Content-Type": "text/plain" },
      { method: "POST", body: JSON.stringify({ _SessionToken: token }) },
    );
    expect(limiter.limit.mock.calls).toEqual([[{ key: `s:${token}` }]]);
  });

  it.each([
    ["トークンなし", () => undefined],
    ["不正な形式", () => "invalid"],
    ["未発行", () => unknownToken("A")],
    ["期限切れ", () => issue(0)],
  ])("%s なら接続元 IP を使い、ここでは拒否しない", async (_, create) => {
    const token = await create();
    const limiter = fakeLimiter(1);
    const res = await setup(limiter).send(
      token ? { "X-Parse-Session-Token": token } : {},
    );
    expect(res.status).toBe(200);
    expect(limiter.limit.mock.calls).toEqual([[{ key: `ip:${IP}` }]]);
  });

  it("架空のトークンを毎回変えても /login の制限を避けられない", async () => {
    const { send } = setup(fakeLimiter(2));
    const attempt = async (char: string) =>
      (
        await send(
          { "X-Parse-Session-Token": unknownToken(char) },
          { method: "POST", path: "/parse/login" },
        )
      ).status;
    expect(await attempt("A")).not.toBe(429);
    expect(await attempt("B")).not.toBe(429);
    expect(await attempt("C")).toBe(429);
  });

  it("検証済みのセッションをルートで読み直さない", async () => {
    const token = await issue();
    const api = createParseApi();
    api.get("/me", async (c) => {
      // D1 を読み直せば 209 になる
      await db.delete(sessions);
      return c.json({ user: (await requireSession(c))?.userObjectId });
    });
    const res = await createApp({ parseApi: api }).request(
      "/parse/me",
      {
        headers: {
          "X-Parse-Application-Id": APP_ID,
          "X-Parse-Session-Token": token,
        },
      },
      { ...env, RATE_LIMITER: fakeLimiter(1) },
    );
    expect(await res.json()).toEqual({ user: "user000001" });
  });

  it("接続元 IP が無ければ共通のキーを使う", async () => {
    const limiter = fakeLimiter(1);
    await setup(limiter).send({ "CF-Connecting-IP": "" });
    await createApp().request(
      "/parse/unknown",
      { headers: { "X-Parse-Application-Id": APP_ID } },
      { ...env, RATE_LIMITER: limiter },
    );
    expect(limiter.limit.mock.calls).toEqual([
      [{ key: "ip:unknown" }],
      [{ key: "ip:unknown" }],
    ]);
  });

  it("キーが違えば別々に数える", async () => {
    const { send } = setup(fakeLimiter(1));
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(429);
    expect((await send({ "CF-Connecting-IP": "192.0.2.2" })).status).toBe(200);
    expect(
      (await send({ "X-Parse-Session-Token": await issue() })).status,
    ).toBe(200);
  });
});

describe("適用範囲", () => {
  it("バッチは本体と要素を同じキーで数え、超過した要素だけを 155 にする", async () => {
    const limiter = fakeLimiter(2);
    const element = { method: "GET", path: "/parse/classes/_Invalid" };
    const res = await setup(limiter).send(
      { "Content-Type": "application/json" },
      {
        method: "POST",
        path: "/parse/batch",
        body: JSON.stringify({ requests: [element, element] }),
      },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject([
      { error: { code: 103 } },
      { error: { code: 155, error: "Too many requests" } },
    ]);
    expect(limiter.limit.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [{ key: `ip:${IP}` }]),
    );
  });

  it("未定義のルートも数える", async () => {
    const { send } = setup(fakeLimiter(0));
    expect((await send({}, { path: "/parse/unknown" })).status).toBe(429);
  });

  it.each([
    ["App ID が不一致", { "X-Parse-Application-Id": "wrong" }, {}, 403],
    ["マスターキー付き", { "X-Parse-Master-Key": MASTER_KEY }, {}, 200],
    ["プリフライト", {}, { method: "OPTIONS" }, 204],
    ["/health", {}, { path: "/health" }, 200],
  ])("%s のリクエストは数えない", async (_, headers, init, status) => {
    const limiter = fakeLimiter(0);
    expect((await setup(limiter).send(headers, init)).status).toBe(status);
    expect(limiter.limit).not.toHaveBeenCalled();
  });
});

describe("無効化", () => {
  it("rate_limit_enabled が false なら制限しない", async () => {
    await setConfig(db, env, "rate_limit_enabled", false);
    const limiter = fakeLimiter(0);
    expect((await setup(limiter).send()).status).toBe(200);
    expect(limiter.limit).not.toHaveBeenCalled();
  });

  it("バインディングが無ければ制限しない", async () => {
    expect((await setup().send()).status).toBe(200);
  });
});
