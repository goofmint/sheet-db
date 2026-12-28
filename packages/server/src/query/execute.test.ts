import { env } from "cloudflare:workers";
import { sql, type SQL } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CacheStoreError } from "../cache/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows } from "../db/schema.ts";
import { executeQuery } from "./execute.ts";
import { parseQueryParams } from "./params.ts";
import { compileWhere } from "./where.ts";

const db = createDb(env.DB);
const date = (iso: string) => ({ __type: "Date", iso });

const DATA: Record<string, Record<string, unknown>> = {
  a: {
    title: "apple",
    score: 10,
    group: 1,
    // キーの順序が違っても日時で並ぶ
    due: { iso: "2026-03-01T00:00:00.000Z", __type: "Date" },
    meta: { level: 2, "it's": 1 },
  },
  b: {
    title: "banana",
    score: 9,
    group: 2,
    due: date("2026-02-01T00:00:00.000Z"),
    meta: { level: 1 },
  },
  c: { title: "apricot", score: null, group: 1 },
  d: { title: "cherry", group: 2, due: date("2026-01-01T00:00:00.000Z") },
  e: { title: "avocado", score: "1", group: 1, meta: { level: 3 } },
};
const created = (index: number) =>
  `2026-12-0${String(9 - index)}T00:00:00.000Z`;

beforeAll(async () => {
  for (const [index, [objectId, data]] of Object.entries(DATA).entries()) {
    for (const sheetName of ["Todo", "Other"]) {
      await db.insert(cacheRows).values({
        sheetName,
        objectId: sheetName === "Todo" ? objectId : `other-${objectId}`,
        rowNumber: index + 3,
        data,
        publicRead: objectId !== "a",
        createdAt: created(index),
        updatedAt: created(index),
      });
    }
  }
});

async function run(
  raw: Record<string, unknown> = {},
  aclSql?: SQL,
  sheetName = "Todo",
) {
  const params = parseQueryParams(raw, { limitMax: 4 });
  const { results, ...rest } = await executeQuery(db, sheetName, params, {
    aclSql,
    compiled: compileWhere(params.where),
  });
  return { ids: results.map(({ objectId }) => objectId).join(""), ...rest };
}

describe("order", () => {
  it.each([
    // 値なし（c: null, d: キーなし）、数値、文字列の順
    ["score", "cdba"],
    ["-score", "eabc"],
    ["objectId", "abcd"],
    ["-objectId", "edcb"],
    ["createdAt", "edcb"],
    ["-updatedAt", "abcd"],
    ["due", "cedb"],
    ["-due", "abdc"],
    ["meta.level", "cdba"],
    ["-meta.it's", "abcd"],
    ["-group,title", "bdac"],
    ["group,-title", "ecad"],
    // 同順なら行番号順
    ["-group", "bdac"],
    ["missing", "abcd"],
  ])("%s で並べる", async (order, expected) => {
    expect((await run({ order })).ids).toBe(expected);
  });
});

describe("limit / skip / count", () => {
  it("上限の件数を行番号順に返し、count を付けない", async () => {
    expect(await run()).toEqual({ ids: "abcd" });
    expect(await run({ limit: 100 })).toEqual({ ids: "abcd" });
  });

  it("ページを切り出しても、count は全体の件数になる", async () => {
    expect(await run({ limit: 2, skip: 1, count: 1 })).toEqual({
      ids: "bc",
      count: 5,
    });
    expect(await run({ skip: 10, count: 1 })).toEqual({ ids: "", count: 5 });
  });

  it("limit=0 なら件数だけを返す", async () => {
    expect(await run({ limit: 0, count: 1, where: { group: 1 } })).toEqual({
      ids: "",
      count: 3,
    });
  });
});

it.each([{}, { title: { $regex: "^a" } }])(
  "limit=0 で count が無ければ、検索せずに空の結果を返す: %j",
  async (where) => {
    const unused = createDb(env.DB);
    const select = vi.spyOn(unused, "select");
    const params = parseQueryParams({ limit: 0, where }, { limitMax: 4 });

    expect(
      await executeQuery(unused, "Todo", params, {
        aclSql: undefined,
        compiled: compileWhere(where),
      }),
    ).toEqual({ results: [] });
    expect(select).not.toHaveBeenCalled();
  },
);

describe("$regex（postFilter）", () => {
  const where = { title: { $regex: "^a" } };

  it("絞り込んだ後に並べ替え・ページング・件数を適用する", async () => {
    expect(await run({ where })).toEqual({ ids: "ace" });
    expect(
      await run({ where, order: "-title", skip: 1, limit: 1, count: 1 }),
    ).toEqual({ ids: "c", count: 3 });
    expect(await run({ where, limit: 0, count: 1 })).toEqual({
      ids: "",
      count: 3,
    });
  });
});

describe("$nearSphere", () => {
  const geo = (latitude: number, longitude: number) => ({
    __type: "GeoPoint",
    latitude,
    longitude,
  });

  beforeAll(async () => {
    const longitudes = { p: 3, q: -179, r: 1, s: 179, t: 2, u: 1 };
    for (const [index, [objectId, longitude]] of Object.entries(
      longitudes,
    ).entries()) {
      await db.insert(cacheRows).values({
        sheetName: "Place",
        objectId,
        rowNumber: index + 3,
        data: { at: geo(0, longitude) },
        publicRead: objectId !== "t",
        createdAt: created(0),
        updatedAt: created(0),
      });
    }
  });

  it.each<[string, Record<string, unknown>, string, number]>([
    ["近い順（同じ距離は行番号順）", {}, "rutp", 6],
    ["order を距離順より優先する", { order: "-objectId" }, "utsr", 6],
    ["並べ替えた後に skip / limit を適用する", { skip: 2, limit: 3 }, "tpq", 6],
  ])("%s", async (_, raw, expected, count) => {
    const where = { at: { $nearSphere: geo(0, 0) } };
    expect(await run({ where, count: 1, ...raw }, undefined, "Place")).toEqual({
      ids: expected,
      count,
    });
  });

  it("距離の上限と ACL を適用し、日付変更線をまたいで並べる", async () => {
    const acl = sql`${cacheRows.publicRead} = 1`;
    const near = (point: unknown, degrees: number) => ({
      where: {
        at: { $nearSphere: point, $maxDistance: (degrees * Math.PI) / 180 },
      },
      count: 1,
    });
    expect(await run(near(geo(0, 0), 2.5), acl, "Place")).toEqual({
      ids: "ru",
      count: 2,
    });
    expect(await run(near(geo(0, 179.5), 2), acl, "Place")).toEqual({
      ids: "sq",
      count: 2,
    });
  });
});

describe("ACL", () => {
  // OR を含む条件でも、他の条件やシートと正しく結合される
  const acl = sql`${cacheRows.publicRead} = 1 OR 0`;

  it.each([{ group: 1 }, { group: 1, title: { $regex: "a" } }])(
    "結果と件数の両方に適用する: %j",
    async (where) => {
      expect(await run({ where, count: 1 }, acl)).toEqual({
        ids: "ce",
        count: 2,
      });
    },
  );
});

it("D1 の失敗は内容を含まない例外にする", async () => {
  const broken = createDb(env.DB);
  vi.spyOn(broken, "batch").mockRejectedValue(new Error("apple"));
  const params = parseQueryParams({ count: 1 }, { limitMax: 4 });
  await expect(
    executeQuery(broken, "Todo", params, {
      aclSql: undefined,
      compiled: compileWhere({}),
    }),
  ).rejects.toThrow(CacheStoreError);
});
