import { env } from "cloudflare:workers";
import { desc, eq, sql } from "drizzle-orm";
import { sqliteTable } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs } from "../db/schema.ts";
import { SheetsApiError } from "../sheets/index.ts";
import type { CellValue } from "../sheets/values.ts";
import { CacheStoreError } from "./errors.ts";
import { dropSheetCache, getCachedSheet } from "./ingest.ts";
import {
  type CacheContext,
  clearRefreshStarted,
  createCacheReader,
  ensureSheetCache,
  getCacheRow,
  getCacheRowSizes,
  getSheetRowsFromCache,
  markRefreshStarted,
  queryCacheRows,
  REFRESH_TIMEOUT_SECONDS,
} from "./read.ts";
import { deleteCacheRow, upsertCacheRow } from "./row.ts";
import { logsOf } from "../../test/logs.ts";

const db = createDb(env.DB);
const START = Date.parse("2026-12-28T00:00:00Z") / 1000;
const TTL = 1800;
const id = (n: number) => `obj${String(n).padStart(7, "0")}`;
const grid = (...titles: string[]): CellValue[][] => [
  ["objectId", "title"],
  [],
  ...titles.map((title, i) => [id(i + 1), title]),
];

function setup(titles = ["a", "b"]) {
  const todo = sheet(grid(...titles));
  const { client } = fakeClient({ Todo: todo });
  const pending: Promise<unknown>[] = [];
  let seconds = START;
  const getSheetsClient = vi.fn<CacheContext["getSheetsClient"]>(() => client);
  const ctx: CacheContext = {
    db,
    env: {},
    getSheetsClient,
    waitUntil: (promise) => void pending.push(promise),
    now: () => new Date(seconds * 1000),
  };
  return {
    ctx,
    client,
    getSheetsClient,
    pending,
    reader: createCacheReader(ctx),
    setTitles: (...next: string[]) => {
      todo.cells = grid(...next);
    },
    advance: (by: number) => {
      seconds += by;
    },
    settle: () => Promise.all(pending.splice(0)),
  };
}

const titlesOf = (rows: { data: Record<string, unknown> }[] = []) =>
  rows.map((row) => row.data.title);

// 同じファイル内のテストは D1 の状態を共有するため、毎回空にする
beforeEach(async () => {
  await db.delete(cacheRows);
  await db.delete(cacheSheets);
  await db.delete(configs);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("キャッシュが無いとき", () => {
  it("同期で取り込んでから返す", async () => {
    const t = setup();

    const result = await t.reader.getSheet("Todo");

    expect(result?.columns).toEqual(["objectId", "title"]);
    expect(titlesOf(result?.rows)).toEqual(["a", "b"]);
    expect(t.client.getSheetValues).toHaveBeenCalledTimes(1);
    expect(t.pending).toEqual([]);
  });

  it("設定の TTL を使う", async () => {
    await setConfig(db, {}, "cache_ttl_seconds", 60);

    expect(await ensureSheetCache(setup().ctx, "Todo")).toMatchObject({
      cached: { fetchedAt: START, expiresAt: START + 60 },
      fresh: true,
      refreshing: false,
    });
  });

  it("TTL の変更は、保存済みの期限を変えずに次の取り込みから反映する", async () => {
    const t = setup();
    await t.reader.getSheet("Todo");
    await setConfig(db, {}, "cache_ttl_seconds", 60);

    t.advance(TTL - 1);
    expect(await ensureSheetCache(t.ctx, "Todo")).toMatchObject({
      cached: { expiresAt: START + TTL },
      fresh: true,
    });

    t.advance(1);
    await ensureSheetCache(t.ctx, "Todo");
    await t.settle();
    expect(await getCachedSheet(db, "Todo")).toMatchObject({
      fetchedAt: START + TTL,
      expiresAt: START + TTL + 60,
    });
  });

  it("シートが無ければ undefined を返し、何も保存しない", async () => {
    const { ctx, reader } = setup();

    expect(await ensureSheetCache(ctx, "None")).toBeUndefined();
    expect(await reader.getSheet("None")).toBeUndefined();
    expect(await reader.getObject("None", id(1))).toBeUndefined();
    expect(await getCachedSheet(db, "None")).toBeUndefined();
  });

  it("シートがあるのに拒否されたら、エラーを伝える", async () => {
    const { client, reader } = setup();
    client.getSheetValues.mockRejectedValue(
      new SheetsApiError("invalid_request", 400),
    );

    await expect(reader.getSheet("Todo")).rejects.toThrow(SheetsApiError);
  });

  it("その他の失敗では、シートの有無を確かめずにエラーを伝える", async () => {
    const { client, reader } = setup();
    client.getSheetValues.mockRejectedValue(
      new SheetsApiError("server_error", 503),
    );

    await expect(reader.getSheet("Todo")).rejects.toMatchObject({
      reason: "server_error",
    });
    expect(client.getSpreadsheetMeta).not.toHaveBeenCalled();
  });
});

describe("最初の取得中に行が更新されたとき", () => {
  it("読めた内容を期限切れとして保存し、次の読み取りで取得し直す", async () => {
    const t = setup();
    t.client.getSheetValues.mockImplementationOnce(async () => {
      const old = grid("a", "b");
      t.advance(1);
      expect(
        await deleteCacheRow(db, "Todo", id(2), { now: t.ctx.now?.() }),
      ).toEqual({ applied: false });
      return old;
    });

    expect(await ensureSheetCache(t.ctx, "Todo")).toMatchObject({
      fresh: false,
      refreshing: false,
    });
    expect(titlesOf(await getSheetRowsFromCache(db, "Todo"))).toEqual([
      "a",
      "b",
    ]);

    t.setTitles("a");
    t.advance(1);
    await t.reader.getSheet("Todo");
    await t.settle();

    expect(await ensureSheetCache(t.ctx, "Todo")).toMatchObject({
      fresh: true,
    });
    expect(titlesOf(await getSheetRowsFromCache(db, "Todo"))).toEqual(["a"]);
  });
});

describe("期限内のとき", () => {
  it("Sheets クライアントを作らずに返す", async () => {
    const t = setup();
    await t.reader.getSheet("Todo");
    t.getSheetsClient.mockClear();
    t.advance(TTL - 1);

    expect(titlesOf((await t.reader.getSheet("Todo"))?.rows)).toEqual([
      "a",
      "b",
    ]);
    expect((await t.reader.getObject("Todo", id(2)))?.data.title).toBe("b");
    expect(await t.reader.getObject("Todo", id(9))).toBeUndefined();
    expect(t.getSheetsClient).not.toHaveBeenCalled();
    expect(t.pending).toEqual([]);
  });
});

describe("期限切れのとき", () => {
  async function expired() {
    const t = setup();
    await t.reader.getSheet("Todo");
    t.client.getSheetValues.mockClear();
    t.setTitles("new");
    t.advance(TTL);
    return t;
  }

  it("再取得を待たずに古い行を返し、完了後は新しい行を返す", async () => {
    const t = await expired();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.client.getSheetValues.mockImplementationOnce(async () => {
      await gate;
      return grid("new");
    });

    expect(titlesOf((await t.reader.getSheet("Todo"))?.rows)).toEqual([
      "a",
      "b",
    ]);
    release();
    await t.settle();

    expect(titlesOf((await t.reader.getSheet("Todo"))?.rows)).toEqual(["new"]);
    expect(await getCachedSheet(db, "Todo")).toMatchObject({
      fetchedAt: START + TTL,
      expiresAt: START + TTL * 2,
      refreshStartedAt: null,
    });
    expect(t.client.getSheetValues).toHaveBeenCalledTimes(1);
  });

  it("同時に読まれても 1 回だけ再取得する", async () => {
    const t = await expired();

    const results = await Promise.all(
      Array.from({ length: 5 }, () => ensureSheetCache(t.ctx, "Todo")),
    );
    await t.settle();

    expect(results.filter((r) => r?.refreshing)).toHaveLength(1);
    expect(t.client.getSheetValues).toHaveBeenCalledTimes(1);
  });

  it("失敗しても古い行を残し、一定時間は再取得しない", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await expired();
    t.client.getSheetValues.mockRejectedValueOnce(
      new SheetsApiError("rate_limited", 429),
    );

    await t.reader.getSheet("Todo");
    await t.settle();
    expect(logsOf(log)).toEqual([
      {
        level: "error",
        event: "cache_refresh_failed",
        sheetName: "Todo",
        errorName: "SheetsApiError",
        errorKind: "quota",
        errorCode: "rate_limited",
        status: 429,
        message: expect.any(String) as string,
      },
    ]);

    t.advance(REFRESH_TIMEOUT_SECONDS - 1);
    expect(await ensureSheetCache(t.ctx, "Todo")).toMatchObject({
      fresh: false,
      refreshing: false,
    });
    expect(titlesOf(await getSheetRowsFromCache(db, "Todo"))).toEqual([
      "a",
      "b",
    ]);

    t.advance(1);
    expect(await ensureSheetCache(t.ctx, "Todo")).toMatchObject({
      refreshing: true,
    });
    await t.settle();
    expect(titlesOf(await getSheetRowsFromCache(db, "Todo"))).toEqual(["new"]);
  });

  it.each([
    [new Error("secret"), "Error"],
    ["secret", "string"],
  ])("想定外の失敗 %s は内容をログに出さない", async (thrown, kind) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await expired();
    t.getSheetsClient.mockRejectedValueOnce(thrown);

    await t.reader.getSheet("Todo");
    await t.settle();

    expect(logsOf(log)).toEqual([
      {
        level: "error",
        event: "cache_refresh_failed",
        sheetName: "Todo",
        errorName: kind,
      },
    ]);
  });

  it("再取得の読み込み中に行が更新されたら置き換えず、次の読み取りで取得し直す", async () => {
    const t = await expired();
    t.client.getSheetValues.mockImplementationOnce(async () => {
      // 読み取った後に、シートとキャッシュの行が更新された
      const old = grid("a", "b");
      t.advance(1);
      await upsertCacheRow(
        db,
        "Todo",
        { objectId: id(1), rowNumber: 3, values: { title: "written" } },
        { now: t.ctx.now?.() },
      );
      return old;
    });

    await t.reader.getSheet("Todo");
    await t.settle();

    expect(titlesOf(await getSheetRowsFromCache(db, "Todo"))).toEqual([
      "written",
      "b",
    ]);
    t.setTitles("written", "b2");
    t.advance(1);
    expect(await ensureSheetCache(t.ctx, "Todo")).toMatchObject({
      fresh: false,
      refreshing: true,
    });
    await t.settle();
    expect(titlesOf(await getSheetRowsFromCache(db, "Todo"))).toEqual([
      "written",
      "b2",
    ]);
  });

  it("シートが無くなっていれば、キャッシュを削除する", async () => {
    const t = await expired();
    const { client } = fakeClient();
    t.getSheetsClient.mockReturnValue(client);

    expect(await t.reader.getSheet("Todo")).toBeDefined();
    await t.settle();

    expect(await getCachedSheet(db, "Todo")).toBeUndefined();
    expect(await t.reader.getSheet("Todo")).toBeUndefined();
  });
});

describe("markRefreshStarted / clearRefreshStarted", () => {
  const at = (seconds: number) => new Date(seconds * 1000);

  it("読んだ後に再取得が済んでいれば、権利を取れない", async () => {
    await ensureSheetCache(setup().ctx, "Todo");

    expect(
      await markRefreshStarted(
        db,
        { sheetName: "Todo", fetchedAt: START - 1 },
        at(START),
      ),
    ).toBeUndefined();
  });

  it("自分が取った権利だけを手放せる", async () => {
    await ensureSheetCache(setup().ctx, "Todo");
    const target = { sheetName: "Todo", fetchedAt: START };
    expect(await markRefreshStarted(db, target, at(START))).toBe(START);

    await clearRefreshStarted(db, "Todo", START - 1);
    expect(await markRefreshStarted(db, target, at(START + 1))).toBeUndefined();

    await clearRefreshStarted(db, "Todo", START);
    expect(await markRefreshStarted(db, target, at(START + 1))).toBe(START + 1);
  });
});

describe("queryCacheRows", () => {
  beforeEach(async () => {
    await ensureSheetCache(setup(["x", "y", "x", "z"]).ctx, "Todo");
  });
  const title = sql`json_extract(${cacheRows.data}, '$.title')`;

  it("条件・並び順・件数を適用し、同順の行は行番号順にする", async () => {
    const rows = await queryCacheRows(db, "Todo", {
      where: sql`${title} <> 'z'`,
      orderBy: [desc(title)],
      limit: 2,
      offset: 1,
    });

    expect(rows.map((r) => r.objectId)).toEqual([id(1), id(3)]);
  });

  it("offset だけでも指定でき、limit 0 は空になる", async () => {
    const rows = await queryCacheRows(db, "Todo", { offset: 2 });

    expect(titlesOf(rows)).toEqual(["x", "z"]);
    expect(await queryCacheRows(db, "Todo", { limit: 0 })).toEqual([]);
  });

  it("他のシートの行を返さない", async () => {
    expect(
      await queryCacheRows(db, "Memo", {
        where: sql`${eq(title, "x")} OR 1 = 1`,
      }),
    ).toEqual([]);
    expect(await getCacheRow(db, "Memo", id(1))).toBeUndefined();
  });

  it("バインド変数の上限を超える数の行の大きさを、シートごとに返す", async () => {
    const others = Array.from({ length: 200 }, (_, i) => id(i + 100));
    const sizes = await getCacheRowSizes(db, "Todo", [id(1), ...others]);

    const row = await getCacheRow(db, "Todo", id(1));
    expect([...sizes]).toEqual([[id(1), JSON.stringify(row?.data).length]]);
    expect((await getCacheRowSizes(db, "Memo", [id(1)])).size).toBe(0);
  });

  it("SQL の失敗は内容を含まないエラーにする", async () => {
    await expect(
      queryCacheRows(db, "Todo", { where: sql`no_such_column = 1` }),
    ).rejects.toThrow(new CacheStoreError());
  });
});

describe("他の要求と競合したとき", () => {
  /** `batch` の前後に処理を挟んだ Db。 */
  function withBatchHook(hook: {
    before?: () => Promise<unknown>;
    after?: () => Promise<unknown>;
  }) {
    const hooked = Object.create(db) as typeof db;
    hooked.batch = (async (statements: Parameters<typeof db.batch>[0]) => {
      await hook.before?.();
      const result = await db.batch(statements);
      await hook.after?.();
      return result;
    }) as unknown as typeof db.batch;
    return hooked;
  }

  it("取り込み直後にキャッシュが消えたらエラーにする", async () => {
    const { ctx } = setup();
    const hooked = withBatchHook({ after: () => dropSheetCache(db, "Todo") });

    await expect(
      ensureSheetCache({ ...ctx, db: hooked }, "Todo"),
    ).rejects.toThrow(CacheStoreError);
  });

  it("行を読む前にキャッシュが消えたら、空にせずエラーにする", async () => {
    const { ctx } = setup();
    await ensureSheetCache(ctx, "Todo");
    const hooked = withBatchHook({ before: () => dropSheetCache(db, "Todo") });

    await expect(
      createCacheReader({ ...ctx, db: hooked }).getSheet("Todo"),
    ).rejects.toThrow(CacheStoreError);
  });

  it("行を読む前に置き換わったら、カラム名も新しいものを返す", async () => {
    const { ctx } = setup();
    await ensureSheetCache(ctx, "Todo");
    const hooked = withBatchHook({
      before: () =>
        db.update(cacheSheets).set({ columns: ["objectId", "new"] }),
    });

    expect(
      (await createCacheReader({ ...ctx, db: hooked }).getSheet("Todo"))
        ?.columns,
    ).toEqual(["objectId", "new"]);
  });

  it("再取得の権利を取る更新が失敗しても、読めた内容を返す", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = setup();
    await t.reader.getSheet("Todo");
    t.advance(TTL);
    const hooked = Object.create(db) as typeof db;
    hooked.update = () => db.update(sqliteTable("no_such_table", {}) as never);

    const reader = createCacheReader({ ...t.ctx, db: hooked });

    expect(titlesOf((await reader.getSheet("Todo"))?.rows)).toEqual(["a", "b"]);
    expect(t.pending).toEqual([]);
    expect(logsOf(log)).toEqual([
      {
        level: "error",
        event: "cache_refresh_failed",
        sheetName: "Todo",
        errorName: "CacheStoreError",
      },
    ]);
  });
});
