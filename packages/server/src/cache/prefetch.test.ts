import { env } from "cloudflare:workers";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs } from "../db/schema.ts";
import { SheetsApiError } from "../sheets/index.ts";
import { getCachedSheet } from "./ingest.ts";
import { prefetchExpiringSheets } from "./prefetch.ts";
import {
  type CacheContext,
  getSheetRowsFromCache,
  REFRESH_TIMEOUT_SECONDS,
} from "./read.ts";
import { logsOf } from "../../test/logs.ts";

const db = createDb(env.DB);
const NOW = Date.parse("2026-12-28T00:00:00Z") / 1000;
const TTL = 1800;

interface Seed {
  /** 現在時刻から期限までの秒数。 */
  expiresIn: number;
  fetchedAt?: number;
  /** 再取得を始めてから経った秒数。 */
  refreshingFor?: number;
}

/** キャッシュの状態と、同じ名前のシートを用意する。 */
async function setup(seeds: Record<string, Seed>) {
  for (const [sheetName, seed] of Object.entries(seeds)) {
    await db.insert(cacheSheets).values({
      sheetName,
      columns: ["objectId"],
      rowCount: 2,
      fetchedAt: seed.fetchedAt ?? NOW - TTL,
      expiresAt: NOW + seed.expiresIn,
      refreshStartedAt:
        seed.refreshingFor === undefined ? null : NOW - seed.refreshingFor,
    });
  }
  const { client } = fakeClient(
    Object.fromEntries(
      Object.keys(seeds).map((name) => [
        name,
        sheet([["objectId", "title"], [], ["obj0000001", name]]),
      ]),
    ),
  );
  const pending: Promise<unknown>[] = [];
  const ctx: CacheContext = {
    db,
    env: {},
    getSheetsClient: () => client,
    waitUntil: (promise) => void pending.push(promise),
    now: () => new Date(NOW * 1000),
  };
  return { ctx, client, settle: () => Promise.all(pending.splice(0)) };
}

beforeEach(async () => {
  await db.delete(cacheRows);
  await db.delete(cacheSheets);
  await db.delete(configs);
});

describe("prefetchExpiringSheets", () => {
  it("期限間近と期限切れのシートだけを、期限の早い順に再取得する", async () => {
    const t = await setup({
      Later: { expiresIn: 301 },
      Boundary: { expiresIn: 300 },
      Expired: { expiresIn: -60 },
      Soon: { expiresIn: 10 },
    });

    expect(await prefetchExpiringSheets(t.ctx)).toEqual({
      started: ["Expired", "Soon", "Boundary"],
      skipped: [],
    });
    await t.settle();

    for (const name of ["Expired", "Soon", "Boundary"]) {
      expect(await getCachedSheet(db, name)).toMatchObject({
        fetchedAt: NOW,
        expiresAt: NOW + TTL,
        refreshStartedAt: null,
      });
      expect((await getSheetRowsFromCache(db, name))[0]?.data.title).toBe(name);
    }
    expect(await getCachedSheet(db, "Later")).toMatchObject({
      fetchedAt: NOW - TTL,
      expiresAt: NOW + 301,
    });
    expect(t.client.getSheetValues).toHaveBeenCalledTimes(3);
  });

  it("対象が無ければ Sheets API を呼ばない", async () => {
    const t = await setup({
      Fresh: { expiresIn: TTL },
      Unfetched: { expiresIn: -NOW, fetchedAt: 0 },
    });

    expect(await prefetchExpiringSheets(t.ctx)).toEqual({
      started: [],
      skipped: [],
    });
    expect(t.client.getSheetValues).not.toHaveBeenCalled();
  });

  it("再取得中のシートは飛ばし、時間切れなら始め直す", async () => {
    const t = await setup({
      Refreshing: { expiresIn: 0, refreshingFor: REFRESH_TIMEOUT_SECONDS - 1 },
      TimedOut: { expiresIn: 1, refreshingFor: REFRESH_TIMEOUT_SECONDS },
    });

    expect(await prefetchExpiringSheets(t.ctx)).toEqual({
      started: ["TimedOut"],
      skipped: ["Refreshing"],
    });
    await t.settle();
  });

  it("上限を超えた分は次回に回す。再取得中のシートは上限に数えない", async () => {
    const t = await setup({
      Refreshing: { expiresIn: 0, refreshingFor: 1 },
      A: { expiresIn: 1 },
      B: { expiresIn: 2 },
      C: { expiresIn: 3 },
    });

    expect(await prefetchExpiringSheets(t.ctx, { maxSheets: 2 })).toEqual({
      started: ["A", "B"],
      skipped: ["Refreshing", "C"],
    });
    await t.settle();

    expect(await prefetchExpiringSheets(t.ctx, { maxSheets: 2 })).toEqual({
      started: ["C"],
      skipped: ["Refreshing"],
    });
    await t.settle();
  });

  it("対象にする期間を変えられる", async () => {
    const t = await setup({ A: { expiresIn: 30 }, B: { expiresIn: 31 } });

    expect(
      await prefetchExpiringSheets(t.ctx, { withinSeconds: 30 }),
    ).toMatchObject({ started: ["A"] });
    await t.settle();
  });

  it("同時に実行しても、同じシートを重ねて取得しない", async () => {
    const t = await setup({ A: { expiresIn: 0 } });

    const results = await Promise.all([
      prefetchExpiringSheets(t.ctx),
      prefetchExpiringSheets(t.ctx),
    ]);
    await t.settle();

    expect(results.flatMap(({ started }) => started)).toEqual(["A"]);
    expect(t.client.getSheetValues).toHaveBeenCalledTimes(1);
  });

  it("1 枚の再取得を始められなくても、残りのシートを続ける", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = await setup({ A: { expiresIn: 0 }, B: { expiresIn: 1 } });
    await db.run(sql`
      CREATE TRIGGER reject_a BEFORE UPDATE ON cache_sheets
      WHEN OLD.sheet_name = 'A' BEGIN SELECT RAISE(ABORT, 'rejected'); END
    `);
    try {
      expect(await prefetchExpiringSheets(t.ctx)).toEqual({
        started: ["B"],
        skipped: ["A"],
      });
      await t.settle();
    } finally {
      await db.run(sql`DROP TRIGGER reject_a`);
    }

    expect(logsOf(log)).toEqual([
      {
        level: "error",
        event: "cache_refresh_failed",
        sheetName: "A",
        errorName: "CacheStoreError",
      },
    ]);
    log.mockRestore();
  });

  it("1 枚の取得に失敗しても、その内容を残して他のシートを更新する", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = await setup({ A: { expiresIn: 0 }, B: { expiresIn: 1 } });
    t.client.getSheetValues.mockRejectedValueOnce(
      new SheetsApiError("server_error", 503),
    );

    await prefetchExpiringSheets(t.ctx);
    await t.settle();

    const states = await Promise.all(
      ["A", "B"].map((name) => getCachedSheet(db, name)),
    );
    expect(states.map((state) => state?.fetchedAt).sort()).toEqual([
      NOW - TTL,
      NOW,
    ]);
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });
});
