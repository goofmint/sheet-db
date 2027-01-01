import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "./index.ts";
import { cacheSheets } from "./schema.ts";

/** 固定の行を返す最小の D1 スタブ。 */
function stubD1(rows: unknown[][]) {
  const raw = vi.fn(() => Promise.resolve(rows));
  const bind = vi.fn(() => ({ raw }));
  const prepare = vi.fn(() => ({ bind }));
  return { d1: { prepare } as unknown as D1Database, prepare, bind };
}

describe("createDb", () => {
  it("渡した D1 にクエリを発行し、JSON カラムを復元する", async () => {
    const { d1, prepare, bind } = stubD1([
      ["Todo", '["objectId","title"]', 12, 1000, 2800, null],
    ]);

    const rows = await createDb(d1)
      .select()
      .from(cacheSheets)
      .where(eq(cacheSheets.sheetName, "Todo"));

    expect(prepare).toHaveBeenCalledWith(
      expect.stringContaining('from "cache_sheets"'),
    );
    expect(bind).toHaveBeenCalledWith("Todo");
    expect(rows).toEqual([
      {
        sheetName: "Todo",
        columns: ["objectId", "title"],
        rowCount: 12,
        fetchedAt: 1000,
        expiresAt: 2800,
        refreshStartedAt: null,
      },
    ]);
  });

  it("スキーマを登録し、query API からテーブルを参照できる", () => {
    const db = createDb(stubD1([]).d1);

    expect(Object.keys(db.query).sort()).toEqual([
      "cacheRows",
      "cacheSheets",
      "configs",
      "emailTokens",
      "logs",
      "sessions",
    ]);
  });
});
