import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets } from "../db/schema.ts";
import { invalidateSheetCache, warmSheetCaches } from "./admin.ts";
import { getCachedSheet, ingestSheet } from "./ingest.ts";
import { getSheetRowsFromCache } from "./read.ts";
import { deleteCacheRow } from "./row.ts";

const db = createDb(env.DB);
const START = Date.parse("2026-12-28T00:00:00Z") / 1000;
const TTL = 1800;
const at = (seconds: number) => new Date((START + seconds) * 1000);
const ID = "object0001";

const { client } = fakeClient({
  Todo: sheet([["objectId", "title"], [], [ID, "a"]]),
});

/** 指定した時刻に始まった取得を行う。`during` は、シートを読んでから保存するまでの処理。 */
async function ingest(startedAt: number, during?: () => Promise<unknown>) {
  await ingestSheet(
    {
      getSheetValues: async (name) => {
        const values = await client.getSheetValues(name);
        await during?.();
        return values;
      },
    },
    db,
    "Todo",
    { ttlSeconds: TTL, now: () => at(startedAt) },
  );
}

beforeEach(async () => {
  await db.delete(cacheRows);
  await db.delete(cacheSheets);
});

it("破棄すると未取得に戻り、同じ秒の取り直しは期限内として保存する", async () => {
  await ingest(0);

  expect(await invalidateSheetCache(db, "Todo", at(10))).toEqual(["Todo"]);
  expect(await getCachedSheet(db, "Todo")).toBeUndefined();
  expect(await getSheetRowsFromCache(db, "Todo")).toEqual([]);
  expect(await invalidateSheetCache(db, "Todo", at(10))).toEqual([]);

  await ingest(10);
  expect(await getCachedSheet(db, "Todo")).toMatchObject({
    expiresAt: START + 10 + TTL,
  });
});

it("破棄より前に始まった取得は、期限切れとして保存する", async () => {
  await ingest(0);

  await ingest(5, () => invalidateSheetCache(db, undefined, at(10)));

  expect(await getCachedSheet(db, "Todo")).toMatchObject({
    expiresAt: START + 5,
  });
});

it("続けて破棄した場合も、2 回目より前に始まった取得は期限切れとする", async () => {
  await ingest(0);
  await invalidateSheetCache(db, "Todo", at(10));

  await ingest(11, async () => {
    expect(await invalidateSheetCache(db, "Todo", at(12))).toEqual([]);
  });

  expect(await getCachedSheet(db, "Todo")).toMatchObject({
    expiresAt: START + 11,
  });
});

it("破棄しても、行の更新より前に始まった取得を期限内とみなさない", async () => {
  await ingest(0);

  await ingest(10, async () => {
    await deleteCacheRow(db, "Todo", ID, { now: at(10) });
    await invalidateSheetCache(db, "Todo", at(10));
  });

  expect(await getCachedSheet(db, "Todo")).toMatchObject({
    expiresAt: START + 10,
  });
});

it("期限切れのキャッシュが残るシートも、再取得を終えてから次へ進む", async () => {
  const { client } = fakeClient({
    A: sheet([["objectId"], [], [ID]]),
    B: sheet([["objectId"], [], [ID]]),
  });
  for (const name of ["A", "B"]) {
    await ingestSheet(client, db, name, { ttlSeconds: 0, now: () => at(0) });
  }
  let running = 0;
  let peak = 0;
  const getSheetValues = async (name: string) => {
    peak = Math.max(peak, ++running);
    const values = await client.getSheetValues(name);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running--;
    return values;
  };

  await warmSheetCaches(
    {
      db,
      env: {},
      getSheetsClient: () => ({ ...client, getSheetValues }),
      waitUntil: () => expect.unreachable(),
      now: () => at(10),
    },
    ["A", "B"],
  );

  expect(peak).toBe(1);
  for (const name of ["A", "B"]) {
    expect(await getCachedSheet(db, name)).toMatchObject({
      expiresAt: START + 10 + TTL,
    });
  }
});
