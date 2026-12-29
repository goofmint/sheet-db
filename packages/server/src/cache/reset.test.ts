import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { createDb } from "../db/index.ts";
import { cacheRows } from "../db/schema.ts";
import {
  getCachedSheet,
  ingestSheet,
  replaceSheetCache,
  resetSheetCaches,
} from "./index.ts";

const db = createDb(env.DB);
const T0 = "2026-01-01T00:00:00.000Z";
const posts = () =>
  fakeClient({
    Posts: sheet([
      ["objectId", "createdAt", "updatedAt"],
      [],
      ["aaaaaaaaa1", T0, T0],
    ]),
  }).client;

describe("resetSheetCaches", () => {
  it("行と状態を破棄し、同じ秒までに始まった取得の保存を拒否する", async () => {
    const now = new Date(1_798_000_000_500);
    const snapshot = await ingestSheet(posts(), db, "Posts", {
      ttlSeconds: 60,
    });
    expect(await getCachedSheet(db, "Posts")).toBeDefined();

    await resetSheetCaches(db, now);
    expect(await getCachedSheet(db, "Posts")).toBeUndefined();
    expect(await db.select().from(cacheRows)).toEqual([]);

    const save = (ms: number) =>
      replaceSheetCache(db, snapshot, {
        ttlSeconds: 60,
        ifNoWriteSince: new Date(ms),
      });
    expect(await save(1_798_000_000_000)).toMatchObject({ replaced: false });
    expect(await save(1_798_000_001_000)).toMatchObject({ replaced: true });
  });
});
