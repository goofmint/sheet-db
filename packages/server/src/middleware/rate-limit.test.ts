import { env as testEnv } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const SESSION = `r:${crypto.randomUUID()}`;
const IP = "192.0.2.1";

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
  it.each([
    [
      "セッショントークン",
      { "X-Parse-Session-Token": SESSION },
      `s:${SESSION}`,
    ],
    ["接続元 IP", {}, `ip:${IP}`],
  ])("%s を使う", async (_, headers, key) => {
    const limiter = fakeLimiter(1);
    await setup(limiter).send(headers);
    expect(limiter.limit.mock.calls).toEqual([[{ key }]]);
  });

  it("本文の _SessionToken も使う", async () => {
    const limiter = fakeLimiter(1);
    await setup(limiter).send(
      { "Content-Type": "text/plain" },
      { method: "POST", body: JSON.stringify({ _SessionToken: SESSION }) },
    );
    expect(limiter.limit.mock.calls).toEqual([[{ key: `s:${SESSION}` }]]);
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
    expect((await send({ "X-Parse-Session-Token": SESSION })).status).toBe(200);
  });
});

describe("適用範囲", () => {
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
    await setConfig(createDb(testEnv.DB), env, "rate_limit_enabled", false);
    const limiter = fakeLimiter(0);
    expect((await setup(limiter).send()).status).toBe(200);
    expect(limiter.limit).not.toHaveBeenCalled();
  });

  it("バインディングが無ければ制限しない", async () => {
    expect((await setup().send()).status).toBe(200);
  });
});
