import { replaceSheetCache } from "../src/cache/index.ts";
import type { Db } from "../src/db/index.ts";
import type { SheetRow } from "../src/sheets/index.ts";

/** `_Groups` のキャッシュを、渡した値の行で置き換える関数を返す。 */
export const groupSeeder =
  (db: Db) =>
  async (
    groups: SheetRow["values"][],
    { ttlSeconds = 1800, now = new Date() } = {},
  ): Promise<void> => {
    await replaceSheetCache(
      db,
      {
        sheetName: "_Groups",
        columns: ["objectId", "name", "users", "groups"],
        metadata: {},
        rows: groups.map((values, i) => ({
          rowNumber: i + 3,
          objectId: `group${String(i).padStart(5, "0")}`,
          values,
          errors: [],
        })),
        skipped: [],
        rowCount: groups.length + 2,
      },
      { ttlSeconds, now: () => now },
    );
  };
