import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import {
  getCachedSheet,
  getSheetRowsFromCache,
  listSheetCacheStatus,
  replaceSheetCache,
} from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs } from "../db/schema.ts";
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

const ID = "object0001";
const INVALIDATE = "/_sheetdb/cache/invalidate";
const STATUS = "/_sheetdb/cache/status";
const master = { "X-Parse-Master-Key": MASTER_KEY };

async function seed(sheetName: string, now = new Date(), ttlSeconds = 1800) {
  await replaceSheetCache(
    db,
    {
      sheetName,
      columns: ["objectId", "title"],
      metadata: {},
      rows: [
        {
          rowNumber: 3,
          objectId: ID,
          values: { objectId: ID, title: "old" },
          errors: [],
        },
      ],
      skipped: [],
      rowCount: 3,
    },
    { ttlSeconds, now: () => now },
  );
}

/** 要求を送り、`waitUntil` の処理が終わるまで待つ。 */
async function send(path: string, init: RequestInit) {
  const ctx = createExecutionContext();
  const headers = new Headers(init.headers);
  headers.set("X-Parse-Application-Id", APP_ID);
  const res = await app.request(
    `/parse${path}`,
    { ...init, headers },
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: await res.json() };
}

const invalidate = (body?: unknown) =>
  send(INVALIDATE, {
    method: "POST",
    headers: { ...master, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const cachedNames = async () =>
  (await listSheetCacheStatus(db)).map((sheet) => sheet.sheetName).sort();

/** 指定したシートだけを持つスプレッドシートに接続する。 */
async function connect(...sheetNames: string[]) {
  await setConfig(db, env, "spreadsheet_id", "spreadsheet");
  await setConfig(db, env, "google_refresh_token", crypto.randomUUID());
  vi.mocked(fetch).mockImplementation((input) => {
    const url = decodeURIComponent(new Request(input).url);
    if (url.startsWith("https://oauth2.googleapis.com/")) {
      return Promise.resolve(
        Response.json({ access_token: "token", expires_in: 3600 }),
      );
    }
    const found = sheetNames.some((name) => url.includes(`'${name}'`));
    return Promise.resolve(
      found
        ? Response.json({
            values: [["objectId", "title"], [], [ID, "new"], ["", "x"]],
          })
        : Response.json({ error: { code: 403 } }, { status: 403 }),
    );
  });
}

beforeEach(async () => {
  for (const table of [cacheRows, cacheSheets, configs]) await db.delete(table);
  // 用意していないシートへのアクセスで、実際の API を呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  for (const name of ["Todo", "Score", "_Users"]) await seed(name);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("マスターキーが無いとき", () => {
  it.each([
    ["GET", STATUS, undefined],
    ["POST", INVALIDATE, undefined],
    ["POST", INVALIDATE, '{"className":1}'],
  ])("%s %s（本文 %s）は 119", async (method, path, body) => {
    expect(
      await send(path, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body }),
      }),
    ).toEqual({
      status: 403,
      body: { code: 119, error: "master key required" },
    });
    expect(await cachedNames()).toEqual(["Score", "Todo", "_Users"]);
  });
});

describe("POST /_sheetdb/cache/invalidate", () => {
  it("指定したシートだけを、行も含めて破棄する", async () => {
    expect(await invalidate({ className: "Todo" })).toEqual({
      status: 200,
      body: { invalidated: ["Todo"] },
    });

    expect(await cachedNames()).toEqual(["Score", "_Users"]);
    expect(await getSheetRowsFromCache(db, "Todo")).toEqual([]);
    expect(await getSheetRowsFromCache(db, "Score")).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["_User", "_Users"])("%s は _Users を破棄する", async (className) => {
    expect((await invalidate({ className })).body).toEqual({
      invalidated: ["_Users"],
    });
  });

  it("キャッシュの無いシートはエラーにしない", async () => {
    for (const className of ["None", "_Role"]) {
      expect(await invalidate({ className })).toEqual({
        status: 200,
        body: { invalidated: [] },
      });
    }
  });

  it("className が無ければ全シートを破棄する", async () => {
    expect(await invalidate({})).toEqual({
      status: 200,
      body: { invalidated: ["Score", "Todo", "_Users"] },
    });
    expect(await cachedNames()).toEqual([]);
    expect(await db.select().from(cacheRows)).toEqual([]);
  });

  it("本文が無くても全シートを破棄する", async () => {
    const result = await send(INVALIDATE, { method: "POST", headers: master });

    expect(result.body).toEqual({ invalidated: ["Score", "Todo", "_Users"] });
  });

  it.each([
    [{ className: "" }, 103],
    [{ className: "a-b" }, 103],
    [{ className: 1 }, 111],
    [{ refresh: "true" }, 111],
    [{ classname: "Todo" }, 142],
  ])("不正な本文 %j は %i とし、何も破棄しない", async (body, code) => {
    expect(await invalidate(body)).toMatchObject({
      status: 400,
      body: { code },
    });
    expect(await cachedNames()).toHaveLength(3);
  });

  it("JSON の Content-Type で本文が空なら 142 とし、何も破棄しない", async () => {
    expect(await invalidate()).toMatchObject({
      status: 400,
      body: { code: 142 },
    });
    expect(await cachedNames()).toHaveLength(3);
  });

  it("JSON 以外の本文は、全シートの指定とみなさず 415", async () => {
    for (const type of ["application/x-www-form-urlencoded", undefined]) {
      expect(
        await send(INVALIDATE, {
          method: "POST",
          headers: { ...master, ...(type && { "Content-Type": type }) },
          // 文字列の本文には Content-Type が自動で付くため、バイト列で送る
          body: new TextEncoder().encode('{"className":"Todo"}'),
        }),
      ).toMatchObject({ status: 415, body: { code: 142 } });
    }
    expect(await cachedNames()).toHaveLength(3);
  });

  it("refresh なら、応答後に取得し直す", async () => {
    await connect("Todo");

    expect(
      (await invalidate({ className: "Todo", refresh: true })).body,
    ).toEqual({ invalidated: ["Todo"] });

    const [row] = await getSheetRowsFromCache(db, "Todo");
    expect(row?.data.title).toBe("new");
  });

  it("refresh は、キャッシュの無かった指定シートも取得する", async () => {
    await connect("Fresh");

    expect(
      (await invalidate({ className: "Fresh", refresh: true })).body,
    ).toEqual({ invalidated: [] });

    expect(await getCachedSheet(db, "Fresh")).toBeDefined();
  });

  it("全シートの refresh は、一部が失敗しても残りを取得する", async () => {
    const log = vi.spyOn(console, "error").mockReturnValue();
    await connect("Todo", "_Users");

    expect(await invalidate({ refresh: true })).toEqual({
      status: 200,
      body: { invalidated: ["Score", "Todo", "_Users"] },
    });

    expect(await cachedNames()).toEqual(["Todo", "_Users"]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("permission_denied"),
    );
  });
});

describe("GET /_sheetdb/cache/status", () => {
  const status = () => send(STATUS, { headers: master });

  it("期限切れも含めて、名前順に状態を返す", async () => {
    await db.delete(cacheSheets);
    await seed("Todo", new Date("2026-12-28T00:00:00.500Z"), 60);
    await seed("Score", new Date("2026-12-28T01:00:00Z"));

    expect(await status()).toEqual({
      status: 200,
      body: {
        results: [
          {
            sheetName: "Score",
            fetchedAt: "2026-12-28T01:00:00.000Z",
            expiresAt: "2026-12-28T01:30:00.000Z",
            rowCount: 3,
            refreshing: false,
          },
          {
            sheetName: "Todo",
            fetchedAt: "2026-12-28T00:00:00.000Z",
            expiresAt: "2026-12-28T00:01:00.000Z",
            rowCount: 3,
            refreshing: false,
          },
        ],
      },
    });
  });

  it.each([
    [0, true],
    [600, false],
  ])("再取得の開始から %i 秒なら refreshing は %s", async (ago, refreshing) => {
    await db
      .update(cacheSheets)
      .set({ refreshStartedAt: Math.floor(Date.now() / 1000) - ago });

    expect((await status()).body).toMatchObject({
      results: [{ refreshing }, { refreshing }, { refreshing }],
    });
  });

  it("未取得（fetched_at が 0）のシートは、状態にも破棄の結果にも含めない", async () => {
    await db.update(cacheSheets).set({ fetchedAt: 0 });

    expect((await status()).body).toEqual({ results: [] });
    expect((await invalidate({})).body).toEqual({ invalidated: [] });
  });

  it("キャッシュが無ければ空", async () => {
    await db.delete(cacheSheets);

    expect((await status()).body).toEqual({ results: [] });
  });
});

it("OpenAPI でマスターキーを必須とする", () => {
  const { paths } = api.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "test", version: "0" },
  });

  for (const operation of [paths?.[INVALIDATE]?.post, paths?.[STATUS]?.get]) {
    expect(operation?.security).toEqual([{ masterKey: [] }]);
    expect(operation?.responses).toHaveProperty("403");
  }
});
