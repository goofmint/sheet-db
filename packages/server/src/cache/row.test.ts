import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets } from "../db/schema.ts";
import { CacheStoreError } from "./errors.ts";
import {
  type CacheRowSource,
  getCachedSheet,
  replaceSheetCache,
} from "./ingest.ts";
import { getCacheRow, getSheetRowsFromCache } from "./read.ts";
import {
  applyWriteToCache,
  deleteCacheRow,
  ensureCachedValues,
  upsertCacheRow,
  type WriteResult,
} from "./row.ts";

const db = createDb(env.DB);
const FETCHED = new Date("2026-12-28T00:00:00Z");
const NOW = new Date("2026-12-28T00:01:00.500Z");
const NOW_SECONDS = Date.parse("2026-12-28T00:01:00Z") / 1000;
const CREATED = "2026-01-02T03:04:05.000Z";
const UPDATED = "2026-02-03T04:05:06.000Z";
const COLUMNS = ["objectId", "title"];

const id = (n: number) => `obj${String(n).padStart(7, "0")}`;

function row(n: number, values: Record<string, unknown> = {}): CacheRowSource {
  const objectId = id(n);
  return {
    rowNumber: n + 2,
    objectId,
    values: { objectId, createdAt: CREATED, updatedAt: UPDATED, ...values },
  };
}

const titles = async (sheetName = "Todo") =>
  (await getSheetRowsFromCache(db, sheetName)).map((r) => [
    r.objectId,
    r.data.title,
  ]);

// 同じファイル内のテストは D1 の状態を共有するため、毎回 2 行ずつの状態に戻す
beforeEach(async () => {
  await db.delete(cacheRows);
  await db.delete(cacheSheets);
  for (const sheetName of ["Todo", "Memo"]) {
    await replaceSheetCache(
      db,
      {
        sheetName,
        columns: COLUMNS,
        metadata: {},
        rows: [1, 2].map((n) => ({
          rowNumber: n + 2,
          objectId: id(n),
          values: { objectId: id(n), title: `t${n}` },
          errors: [],
        })),
        skipped: [],
        rowCount: 4,
      },
      { ttlSeconds: 1800, now: () => FETCHED },
    );
  }
});

describe("upsertCacheRow", () => {
  it("新しい行を、ACL を専用列に分けて追加する", async () => {
    const result = await upsertCacheRow(
      db,
      "Todo",
      row(3, {
        title: "牛乳",
        done: false,
        _public_read: true,
        _users_update: ["u1"],
        _groups_delete: ["editors"],
      }),
      { now: NOW },
    );

    expect(result).toEqual({ applied: true });
    expect(await getCacheRow(db, "Todo", id(3))).toEqual({
      sheetName: "Todo",
      objectId: id(3),
      rowNumber: 5,
      data: {
        title: "牛乳",
        done: false,
        createdAt: CREATED,
        updatedAt: UPDATED,
      },
      publicRead: true,
      publicUpdate: false,
      publicDelete: false,
      usersRead: [],
      usersUpdate: ["u1"],
      usersDelete: [],
      groupsRead: [],
      groupsUpdate: [],
      groupsDelete: ["editors"],
      createdAt: CREATED,
      updatedAt: UPDATED,
    });
    expect(await titles("Memo")).toHaveLength(2);
  });

  it("既存の行は全体を差し替え、他の行と他のシートは変えない", async () => {
    await upsertCacheRow(
      db,
      "Todo",
      row(1, { title: "旧", note: "消える", _public_read: true }),
    );
    await upsertCacheRow(db, "Todo", {
      ...row(1, { title: "新", _users_read: ["u1"] }),
      rowNumber: 9,
    });

    expect(await getCacheRow(db, "Todo", id(1))).toMatchObject({
      rowNumber: 9,
      data: { title: "新", createdAt: CREATED, updatedAt: UPDATED },
      publicRead: false,
      usersRead: ["u1"],
    });
    expect((await getCacheRow(db, "Todo", id(1)))?.data).not.toHaveProperty(
      "note",
    );
    expect(await titles()).toEqual([
      [id(2), "t2"],
      [id(1), "新"],
    ]);
    expect(await titles("Memo")).toEqual([
      [id(1), "t1"],
      [id(2), "t2"],
    ]);
  });

  it("書き込みの時刻を記録し、期限は変えない", async () => {
    const before = await getCachedSheet(db, "Todo");

    await upsertCacheRow(db, "Todo", row(3), { now: NOW });

    expect(await getCachedSheet(db, "Todo")).toEqual({
      ...before,
      rowCount: 5,
      lastWriteAt: NOW_SECONDS,
    });
    expect((await getCachedSheet(db, "Memo"))?.lastWriteAt).toBeNull();
  });

  it("途中の行の更新では、最終行番号を減らさない", async () => {
    await upsertCacheRow(db, "Todo", row(1));

    expect((await getCachedSheet(db, "Todo"))?.rowCount).toBe(4);
  });

  it("未取得のシートには行を保存せず、続けて書いても未取得のままにする", async () => {
    expect(await upsertCacheRow(db, "None", row(1))).toEqual({
      applied: false,
    });

    expect(await upsertCacheRow(db, "None", row(1))).toEqual({
      applied: false,
    });
    expect(await titles("None")).toEqual([]);
    expect(await getCachedSheet(db, "None")).toBeUndefined();
  });

  it("D1 の失敗では何も変えず、内容を含まないエラーにする", async () => {
    await expect(
      upsertCacheRow(db, "Todo", row(3, { title: "secret" }), {
        columns: null as never,
      }),
    ).rejects.toThrow(new CacheStoreError());
    expect(await titles()).toEqual([
      [id(1), "t1"],
      [id(2), "t2"],
    ]);
  });
});

describe("deleteCacheRow", () => {
  it("対象の行だけを除き、最終行番号は変えない", async () => {
    expect(await deleteCacheRow(db, "Todo", id(2), { now: NOW })).toEqual({
      applied: true,
    });

    expect(await titles()).toEqual([[id(1), "t1"]]);
    expect(await titles("Memo")).toHaveLength(2);
    expect(await getCachedSheet(db, "Todo")).toMatchObject({
      rowCount: 4,
      lastWriteAt: NOW_SECONDS,
    });
  });

  it("行が無くてもエラーにせず、未取得のシートなら applied を false にする", async () => {
    expect(await deleteCacheRow(db, "Todo", id(9))).toEqual({ applied: true });
    expect(await deleteCacheRow(db, "None", id(1))).toEqual({
      applied: false,
    });
  });
});

describe("ensureCachedValues", () => {
  const ensure = (n: number, expected: Record<string, string | boolean>) =>
    ensureCachedValues(db, "Todo", id(n), expected, { now: NOW });
  const expiry = FETCHED.getTime() / 1000 + 1800;

  it("値が一致する行は残し、期限を変えずに書き込み時刻を記録する", async () => {
    await upsertCacheRow(db, "Todo", row(2, { title: "x", done: true }), {
      now: NOW,
    });

    await ensure(2, { title: "x", done: true });

    expect(await getCacheRow(db, "Todo", id(2))).toBeDefined();
    expect(await getCachedSheet(db, "Todo")).toMatchObject({
      expiresAt: expiry,
      lastWriteAt: NOW_SECONDS,
    });
  });

  it.each([
    ["値が違う", 2, { title: "x" }],
    ["一部の値が無い", 2, { title: "t2", done: true }],
    ["行が無い", 9, { title: "x" }],
  ])("%sなら、その行だけを除いて期限切れにする", async (_, n, expected) => {
    const others = (await getSheetRowsFromCache(db, "Todo")).filter(
      ({ objectId }) => objectId !== id(n),
    );

    await ensure(n, expected);

    expect(await getSheetRowsFromCache(db, "Todo")).toEqual(others);
    expect(await getCachedSheet(db, "Todo")).toMatchObject({
      expiresAt: 0,
      lastWriteAt: NOW_SECONDS,
    });
    expect((await getCachedSheet(db, "Memo"))?.expiresAt).toBe(expiry);
  });
});

it("古い時刻の更新が後から確定しても、書き込み時刻を後退させない", async () => {
  const earlier = new Date(NOW.getTime() - 10_000);
  await ensureCachedValues(db, "Todo", id(1), { title: "t1" }, { now: NOW });

  await ensureCachedValues(
    db,
    "Todo",
    id(1),
    { title: "t1" },
    { now: earlier },
  );
  await upsertCacheRow(db, "Todo", row(1), { now: earlier });
  await deleteCacheRow(db, "Todo", id(2), { now: earlier });

  expect((await getCachedSheet(db, "Todo"))?.lastWriteAt).toBe(NOW_SECONDS);
});

describe("applyWriteToCache", () => {
  const write = (
    operation: WriteResult["operation"],
    source: CacheRowSource,
  ): WriteResult => ({
    operation,
    sheetName: "Todo",
    ...source,
    columns: [...COLUMNS, "added"],
    rowCount: 7,
  });

  it.each([
    ["create", row(3, { title: "new" }), [id(1), id(2), id(3)]],
    ["update", row(2, { title: "new" }), [id(1), id(2)]],
    ["delete", { ...row(2), values: {} }, [id(1)]],
  ] as const)(
    "%s を反映し、カラム名と最終行番号も更新する",
    async (operation, source, ids) => {
      expect(
        await applyWriteToCache(db, write(operation, source), { now: NOW }),
      ).toEqual({ applied: true });

      expect((await titles()).map(([objectId]) => objectId)).toEqual(ids);
      expect((await getCacheRow(db, "Todo", source.objectId))?.data.title).toBe(
        operation === "delete" ? undefined : "new",
      );
      expect(await getCachedSheet(db, "Todo")).toMatchObject({
        columns: [...COLUMNS, "added"],
        rowCount: 7,
        lastWriteAt: NOW_SECONDS,
      });
    },
  );
});
