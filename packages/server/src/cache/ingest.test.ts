import { env } from "cloudflare:workers";
import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets } from "../db/schema.ts";
import type { SheetRow, SheetSnapshot } from "../sheets/index.ts";
import type { CellValue } from "../sheets/values.ts";
import { CacheStoreError } from "./errors.ts";
import {
  dropSheetCache,
  getCachedSheet,
  ingestSheet,
  replaceSheetCache,
  snapshotToCacheRows,
} from "./ingest.ts";
import { upsertCacheRow } from "./row.ts";

const db = createDb(env.DB);
const NOW = new Date("2026-12-28T00:00:00.500Z");
const NOW_SECONDS = Date.parse("2026-12-28T00:00:00Z") / 1000;
const CREATED = "2026-01-02T03:04:05.000Z";
const UPDATED = "2026-02-03T04:05:06.000Z";
const options = { ttlSeconds: 1800, now: () => NOW };

const id = (n: number) => `obj${String(n).padStart(7, "0")}`;

function row(n: number, values: SheetRow["values"] = {}): SheetRow {
  const objectId = id(n);
  return {
    rowNumber: n + 2,
    objectId,
    values: { objectId, createdAt: CREATED, updatedAt: UPDATED, ...values },
    errors: [],
  };
}

function snapshot(
  rows: SheetRow[],
  overrides: Partial<SheetSnapshot> = {},
): SheetSnapshot {
  return {
    sheetName: "Todo",
    columns: ["objectId", "createdAt", "updatedAt", "", "title"],
    metadata: {},
    rows,
    skipped: [],
    rowCount: rows.length + 2,
    ...overrides,
  };
}

const storedRows = (sheetName = "Todo") =>
  db
    .select()
    .from(cacheRows)
    .where(eq(cacheRows.sheetName, sheetName))
    .orderBy(asc(cacheRows.rowNumber));

const clientOf = (grid: CellValue[][]) => ({
  getSheetValues: () => Promise.resolve(grid),
});

// 同じファイル内のテストは D1 の状態を共有するため、毎回空にする
beforeEach(async () => {
  await db.delete(cacheRows);
  await db.delete(cacheSheets);
});

describe("snapshotToCacheRows", () => {
  it("ACL を専用列に、objectId 以外の残りを data に分ける", () => {
    const [result] = snapshotToCacheRows(
      snapshot([
        row(1, {
          title: "牛乳",
          done: false,
          score: 0,
          _public_read: true,
          _users_update: ["u1"],
          _groups_delete: ["editors"],
        }),
      ]),
      NOW,
    );

    expect(result).toEqual({
      sheetName: "Todo",
      objectId: id(1),
      rowNumber: 3,
      data: {
        title: "牛乳",
        done: false,
        score: 0,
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
  });

  it("日時が無ければ、専用列と data の両方に now を入れる", () => {
    const target = row(1);
    delete target.values.updatedAt;

    const [result] = snapshotToCacheRows(snapshot([target]), NOW);

    expect(result).toMatchObject({
      createdAt: CREATED,
      updatedAt: NOW.toISOString(),
      data: { createdAt: CREATED, updatedAt: NOW.toISOString() },
    });
  });
});

describe("replaceSheetCache", () => {
  it("バインド変数の上限を超える行数を、行番号を保って保存する", async () => {
    const rows = Array.from({ length: 151 }, (_, i) =>
      row(i + 1, { title: `t${i + 1}` }),
    );

    await replaceSheetCache(db, snapshot(rows, { rowCount: 200 }), options);

    const stored = await storedRows();
    expect(stored.map((r) => [r.objectId, r.rowNumber, r.data.title])).toEqual(
      rows.map((r) => [r.objectId, r.rowNumber, r.values.title]),
    );
    expect(await getCachedSheet(db, "Todo")).toEqual({
      sheetName: "Todo",
      columns: ["objectId", "createdAt", "updatedAt", "", "title"],
      rowCount: 200,
      fetchedAt: NOW_SECONDS,
      expiresAt: NOW_SECONDS + 1800,
      refreshStartedAt: null,
      lastWriteAt: null,
    });
  });

  it("ACL を INTEGER と JSON 配列で保存する", async () => {
    await replaceSheetCache(
      db,
      snapshot([row(1, { _public_read: true, _users_read: ["u1"] })]),
      options,
    );

    expect(
      await env.DB.prepare(
        "SELECT public_read, public_update, users_read, groups_read FROM cache_rows",
      ).first(),
    ).toEqual({
      public_read: 1,
      public_update: 0,
      users_read: '["u1"]',
      groups_read: "[]",
    });
  });

  it("再取り込みで消えた行を除き、再取得中の印を外し、他のシートは変えない", async () => {
    await replaceSheetCache(db, snapshot([row(1), row(2)]), options);
    await replaceSheetCache(
      db,
      snapshot([row(1)], { sheetName: "Memo" }),
      options,
    );
    await db.update(cacheSheets).set({ refreshStartedAt: 1 });

    await replaceSheetCache(
      db,
      snapshot([row(2, { title: "新" })], { columns: ["objectId", "title"] }),
      { ttlSeconds: 60, now: () => new Date(NOW.getTime() + 10_000) },
    );

    const stored = await storedRows();
    expect(stored.map((r) => [r.objectId, r.data.title])).toEqual([
      [id(2), "新"],
    ]);
    expect(await getCachedSheet(db, "Todo")).toEqual({
      sheetName: "Todo",
      columns: ["objectId", "title"],
      rowCount: 3,
      fetchedAt: NOW_SECONDS + 10,
      expiresAt: NOW_SECONDS + 70,
      refreshStartedAt: null,
      lastWriteAt: null,
    });
    expect(await storedRows("Memo")).toHaveLength(1);
    expect((await getCachedSheet(db, "Memo"))?.refreshStartedAt).toBe(1);
  });

  it("データの無いシートも取得済みとして記録する", async () => {
    await replaceSheetCache(db, snapshot([row(1)]), options);
    await replaceSheetCache(db, snapshot([]), { ttlSeconds: 1800 });

    expect(await storedRows()).toEqual([]);
    expect((await getCachedSheet(db, "Todo"))?.rowCount).toBe(2);
  });

  it("途中で失敗すれば以前の内容を残し、エラーにシートの内容を含めない", async () => {
    await replaceSheetCache(db, snapshot([row(1)]), options);
    // 別の INSERT 文に分かれる位置で主キーを重複させる
    const rows = Array.from({ length: 10 }, (_, i) =>
      row(i + 1, { title: "secret" }),
    );
    rows.push({ ...row(1), rowNumber: 99 });

    const error: unknown = await replaceSheetCache(
      db,
      snapshot(rows),
      options,
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CacheStoreError);
    expect((error as Error).message).not.toContain("secret");
    expect((error as Error).cause).toBeUndefined();
    expect((await storedRows()).map((r) => r.objectId)).toEqual([id(1)]);
    expect((await getCachedSheet(db, "Todo"))?.rowCount).toBe(3);
  });

  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER])(
    "有効期間 %s を拒否する",
    async (ttlSeconds) => {
      await expect(
        replaceSheetCache(db, snapshot([]), { ttlSeconds }),
      ).rejects.toThrow(RangeError);
    },
  );
});

describe("ingestSheet", () => {
  it("シートを読んで保存し、復号できない ACL は権限なしにする", async () => {
    const result = await ingestSheet(
      clientOf([
        ["objectId", "_public_read", "_users_read", "_groups_read", "score"],
        ["", "", "", "", '{"type":"number"}'],
        [id(1), "maybe", "[broken", '["editors"]', "42"],
        [],
        [id(3), true, "", "", 0],
      ]),
      db,
      "Todo",
      options,
    );

    expect(result.rows.map((r) => r.objectId)).toEqual([id(1), id(3)]);
    const now = NOW.toISOString();
    expect(await storedRows()).toMatchObject([
      {
        rowNumber: 3,
        publicRead: false,
        usersRead: [],
        groupsRead: ["editors"],
        data: { score: 42, createdAt: now, updatedAt: now },
        createdAt: now,
        updatedAt: now,
      },
      { rowNumber: 5, publicRead: true, data: { score: 0 } },
    ]);
    expect((await getCachedSheet(db, "Todo"))?.rowCount).toBe(5);
  });

  it("読み込みの開始時刻を取得時刻とする", async () => {
    const now = vi
      .fn(() => new Date(NOW.getTime() + 60_000))
      .mockReturnValueOnce(NOW);

    await ingestSheet(clientOf([["objectId"]]), db, "Todo", {
      ttlSeconds: 10,
      now,
    });

    expect((await getCachedSheet(db, "Todo"))?.expiresAt).toBe(
      NOW_SECONDS + 10,
    );
  });

  it("有効期間が不正なら、シートを読まずに拒否する", async () => {
    const getSheetValues = vi.fn(() => Promise.resolve([["objectId"]]));

    await expect(
      ingestSheet({ getSheetValues }, db, "Todo", { ttlSeconds: -1 }),
    ).rejects.toThrow(RangeError);
    expect(getSheetValues).not.toHaveBeenCalled();
  });

  it("読み込みに失敗すればキャッシュを変えない", async () => {
    await replaceSheetCache(db, snapshot([row(1)]), options);
    const client = { getSheetValues: () => Promise.reject(new Error("down")) };

    await expect(
      ingestSheet(client, db, "Todo", { ttlSeconds: 1800 }),
    ).rejects.toThrow("down");
    expect(await storedRows()).toHaveLength(1);
  });
});

describe("行単位の更新との競合", () => {
  const written = (offsetSeconds: number) =>
    db.update(cacheSheets).set({
      lastWriteAt: NOW_SECONDS + offsetSeconds,
      refreshStartedAt: NOW_SECONDS,
    });
  const replaceWith = (rows: SheetRow[]) =>
    replaceSheetCache(db, snapshot(rows), { ...options, ifNoWriteSince: NOW });

  it.each([0, 1])(
    "読み込みの開始から %i 秒後の更新があれば、何も変えない",
    async (offset) => {
      await replaceSheetCache(db, snapshot([row(1), row(2)]), options);
      await written(offset);
      const before = await getCachedSheet(db, "Todo");

      expect(await replaceWith([row(1, { title: "古い" })])).toEqual({
        replaced: false,
      });

      expect((await storedRows()).map((r) => r.data.title)).toEqual([
        undefined,
        undefined,
      ]);
      expect(await getCachedSheet(db, "Todo")).toEqual(before);
    },
  );

  it("開始より前の更新だけなら置き換え、更新の時刻は残す", async () => {
    await replaceSheetCache(db, snapshot([row(1), row(2)]), options);
    await written(-1);

    expect(await replaceWith([row(1)])).toEqual({ replaced: true });

    expect(await storedRows()).toHaveLength(1);
    expect(await getCachedSheet(db, "Todo")).toMatchObject({
      refreshStartedAt: null,
      lastWriteAt: NOW_SECONDS - 1,
    });
  });

  it("他のシートの更新は影響しない", async () => {
    await replaceSheetCache(db, snapshot([], { sheetName: "Memo" }), options);
    await written(1);

    expect(await replaceWith([row(1)])).toEqual({ replaced: true });
  });

  it("ifNotIngested は、取得済みのシートを変えない", async () => {
    const replace = (n: number) =>
      replaceSheetCache(db, snapshot([row(n)]), {
        ...options,
        ifNotIngested: true,
      });

    expect(await replace(1)).toEqual({ replaced: true });
    expect(await replace(2)).toEqual({ replaced: false });
    expect((await storedRows()).map((r) => r.objectId)).toEqual([id(1)]);
  });

  it("未取得のシートの書き込み時刻だけがあれば、ifNotIngested でも保存する", async () => {
    await upsertCacheRow(db, "Todo", row(1), { now: NOW });

    expect(await replaceWith([row(1)])).toEqual({ replaced: false });
    expect(
      await replaceSheetCache(db, snapshot([row(1)]), {
        ...options,
        ifNotIngested: true,
      }),
    ).toEqual({ replaced: true });
    expect(await storedRows()).toHaveLength(1);
  });

  it("競合以外の失敗はエラーにする", async () => {
    await expect(replaceWith([row(1), row(1)])).rejects.toThrow(
      CacheStoreError,
    );
  });
});

describe("dropSheetCache", () => {
  it("対象のシートだけを削除し、未取得の状態に戻す", async () => {
    await replaceSheetCache(db, snapshot([row(1)]), options);
    await replaceSheetCache(
      db,
      snapshot([row(1)], { sheetName: "Memo" }),
      options,
    );

    await dropSheetCache(db, "Todo");

    expect(await storedRows()).toEqual([]);
    expect(await getCachedSheet(db, "Todo")).toBeUndefined();
    expect(await storedRows("Memo")).toHaveLength(1);
    await expect(dropSheetCache(db, "Todo")).resolves.toBeUndefined();
  });
});
