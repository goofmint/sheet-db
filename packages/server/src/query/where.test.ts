import { env } from "cloudflare:workers";
import { and, asc, eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { queryCacheRows } from "../cache/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows } from "../db/schema.ts";
import { ParseError } from "../errors/index.ts";
import {
  compileWhere,
  sortByDistance,
  UNSUPPORTED_WHERE_OPERATORS,
} from "./where.ts";

const db = createDb(env.DB);
const date = (iso: string) => ({ __type: "Date", iso });
const pointer = (className: string, objectId: string) => ({
  __type: "Pointer",
  className,
  objectId,
});

const geo = (latitude: number, longitude: number) => ({
  __type: "GeoPoint",
  latitude,
  longitude,
});
const box = (...corners: unknown[]) => ({ $within: { $box: corners } });

const DATA: Record<string, Record<string, unknown>> = {
  a: {
    title: "apple",
    score: 1,
    done: true,
    due: date("2026-01-01T00:00:00.000Z"),
    owner: pointer("_User", "u1"),
    tags: ["x", "y"],
    meta: { level: 1, "it's": "q", nested: { ok: true } },
  },
  b: {
    title: "Banana",
    score: 2.5,
    done: false,
    due: date("2026-06-01T00:00:00.000Z"),
    owner: pointer("_User", "u2"),
    tags: ["y", 1, null],
    meta: { level: 2 },
  },
  c: {
    title: "100",
    score: 100,
    owner: pointer("Team", "u1"),
    tags: [],
    dates: [date("2026-03-01T00:00:00.000Z"), pointer("_User", "u9")],
  },
  // 型の混在と、JSON の null
  d: { title: 100, score: "2", done: 1, due: "2026-01-01", owner: null },
  e: { 名前: "太郎", title: "\u{1F600}", tags: "x", __proto: 1 },
  f: { title: '"; DROP TABLE cache_rows; --', meta: { "0": "zero" } },
};
const at = (index: number) => `2026-12-0${String(index + 1)}T00:00:00.000Z`;

beforeAll(async () => {
  for (const [index, [objectId, data]] of Object.entries(DATA).entries()) {
    await db.insert(cacheRows).values({
      sheetName: "Todo",
      objectId,
      rowNumber: index + 3,
      data,
      createdAt: at(index),
      updatedAt: at(index),
    });
  }
  await db.insert(cacheRows).values({
    sheetName: "Other",
    objectId: "z",
    rowNumber: 3,
    data: DATA.a ?? {},
    createdAt: at(0),
    updatedAt: at(0),
  });
});

const allRows = () =>
  db
    .select()
    .from(cacheRows)
    .where(eq(cacheRows.sheetName, "Todo"))
    .orderBy(asc(cacheRows.rowNumber));

const ids = (rows: { objectId: string }[]) =>
  rows.map(({ objectId }) => objectId).join("");

/** SQL で候補を絞り、必要なら postFilter を適用する。呼び出し側と同じ使い方。 */
async function find(where: unknown): Promise<string> {
  const compiled = compileWhere(where);
  const rows = await db
    .select()
    .from(cacheRows)
    .where(and(eq(cacheRows.sheetName, "Todo"), compiled.sql))
    .orderBy(asc(cacheRows.rowNumber));
  return ids(compiled.postFilter ? rows.filter(compiled.postFilter) : rows);
}

/** 常に真の $regex を足して、SQL を使わず JavaScript だけで全行を評価する。 */
async function findInJs(where: Record<string, unknown>): Promise<string> {
  const { postFilter } = compileWhere({
    $and: [where, { objectId: { $regex: "" } }],
  });
  if (!postFilter) throw new Error("postFilter がありません");
  return ids((await allRows()).filter(postFilter));
}

function toSql(where: unknown, dataColumn?: string) {
  const { sql: condition } = compileWhere(
    where,
    dataColumn === undefined ? {} : { dataColumn },
  );
  const query = db
    .select({ one: sql`1` })
    .from(cacheRows)
    .where(condition)
    .toSQL();
  return { sql: query.sql.split(" where ")[1], params: query.params };
}

function thrownBy(where: unknown): unknown {
  try {
    compileWhere(where);
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("compileWhere の検索結果", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["空の where", {}, "abcdef"],
    ["文字列の等価", { title: "apple" }, "a"],
    ["数値と文字列を区別する", { title: "100" }, "c"],
    ["数値の等価", { title: 100 }, "d"],
    ["真偽値と 1 を区別する", { done: true }, "a"],
    ["false", { done: false }, "b"],
    ["数値の 1 は true に一致しない", { done: 1 }, "d"],
    ["Date", { due: date("2026-01-01T09:00:00+09:00") }, "a"],
    ["Pointer は className も比べる", { owner: pointer("_User", "u1") }, "a"],
    ["null は値なしと JSON の null", { owner: null }, "def"],
    ["配列は要素のどれかに一致", { tags: "x" }, "ae"],
    ["配列の中の null", { tags: { $in: [null] } }, "bdf"],
    ["配列の中の Date", { dates: date("2026-03-01T00:00:00.000Z") }, "c"],
    ["配列の中の Pointer", { dates: pointer("_User", "u9") }, "c"],
    ["オブジェクトの中の値には一致しない", { meta: 1 }, ""],
    ["複数のフィールドは AND", { tags: "y", score: 1 }, "a"],
    [
      "SQL に見える値",
      { title: '"; DROP TABLE cache_rows; --', "meta.level": null },
      "f",
    ],

    ["ドット区切りのパス", { "meta.level": 2 }, "b"],
    ["深いパス", { "meta.nested.ok": true }, "a"],
    ["引用符を含むパス", { "meta.it's": "q" }, "a"],
    ["数字のキー", { "meta.0": "zero" }, "f"],
    ["配列の添字にはならない", { "tags.0": "x" }, ""],
    ["日本語のカラム名", { 名前: "太郎" }, "e"],

    ["$lt", { score: { $lt: 2.5 } }, "a"],
    ["$lte", { score: { $lte: 2.5 } }, "ab"],
    ["$gt", { score: { $gt: 2.5 } }, "c"],
    ["$gte は範囲にできる", { score: { $gte: 1, $lt: 100 } }, "ab"],
    ["文字列の比較", { title: { $gte: "a" } }, "ae"],
    ["文字列はコードポイント順", { title: { $gt: "\uFFFD" } }, "e"],
    ["文字列は前方一致より長い方が後", { title: { $gt: "appl" } }, "ae"],
    ["文字列の $lte", { title: { $lte: "100" } }, "cf"],
    ["Date の比較", { due: { $gt: date("2026-01-01T00:00:00Z") } }, "b"],
    ["配列の要素の比較", { tags: { $gte: 1 } }, "b"],
    ["配列の Date の比較", { dates: { $lt: date("2027-01-01") } }, "c"],

    ["$ne は値なしにも一致", { title: { $ne: "apple" } }, "bcdef"],
    ["$ne null", { owner: { $ne: null } }, "abc"],
    ["$ne は配列に含まない", { tags: { $ne: "y" } }, "cdef"],
    ["$in は型の混在を許す", { title: { $in: ["apple", 100] } }, "ad"],
    [
      "$in の全種類",
      {
        $or: [
          {
            due: {
              $in: [date("2026-06-01"), date("2026-01-01"), true, false],
            },
          },
          { owner: { $in: [pointer("Team", "u1"), pointer("Team", "u2")] } },
          { score: { $in: [7, 8, 1, 2] } },
        ],
      },
      "abc",
    ],
    ["空の $in", { title: { $in: [] } }, ""],
    ["$nin", { title: { $nin: ["apple", "Banana"] } }, "cdef"],
    ["空の $nin", { title: { $nin: [] } }, "abcdef"],
    ["$exists: true", { done: { $exists: true } }, "abd"],
    ["$exists: false", { done: { $exists: false } }, "cef"],
    ["$all", { tags: { $all: ["y", "x"] } }, "a"],
    ["空の $all", { tags: { $all: [] } }, ""],

    ["$or", { $or: [{ score: 1 }, { title: "Banana" }] }, "ab"],
    ["$or と他の条件は AND", { $or: [{ score: 1 }, {}], done: false }, "b"],
    ["$and", { $and: [{ tags: "x" }, { tags: "y" }] }, "a"],
    ["$nor", { $nor: [{ score: 1 }, { title: "Banana" }] }, "cdef"],
    [
      "論理演算子の入れ子",
      { $nor: [{ $and: [{ tags: "x" }, { $or: [{ score: 1 }] }] }] },
      "bcdef",
    ],

    ["objectId", { objectId: "b" }, "b"],
    ["objectId の $in", { objectId: { $in: ["a", "c", "z"] } }, "ac"],
    ["objectId の null", { objectId: null }, ""],
    ["objectId の $ne null", { objectId: { $ne: null } }, "abcdef"],
    ["objectId の $exists", { objectId: { $exists: true } }, "abcdef"],
    ["createdAt（Date）", { createdAt: { $lt: date(at(1)) } }, "a"],
    ["updatedAt（文字列）", { updatedAt: { $gte: "2026-12-05" } }, "ef"],
    ["createdAt の等価", { createdAt: date(at(2)) }, "c"],
  ])("%s", async (_, where, expected) => {
    expect(await find(where)).toBe(expected);
    expect(await findInJs(where)).toBe(expected);
  });

  it("大量の $in / $nin でもバインド変数は 1 つ", async () => {
    const values = Array.from({ length: 1000 }, (_, i) => `v${String(i)}`);
    expect(await find({ title: { $in: [...values, "apple"] } })).toBe("a");
    expect(await find({ title: { $nin: [...values, "apple"] } })).toBe("bcdef");
    expect(toSql({ title: { $in: values } }).params).toHaveLength(1);
  });

  it("上限いっぱいの条件を D1 で実行できる", async () => {
    const branch = (i: number) => ({
      tags: { $in: ["n", i] },
    });
    // $or 自体で 1、分岐ごとに 2
    const where = { $or: Array.from({ length: 24 }, (_, i) => branch(i)) };
    expect(await find(where)).toBe("b");

    let nested: Record<string, unknown> = { score: 1 };
    for (let i = 0; i < 24; i += 1) nested = { $nor: [nested] };
    expect(await find(nested)).toBe("a");
  });
});

describe("$regex", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["文字列だけに一致", { title: { $regex: "^1" } }, "c"],
    ["$options", { title: { $regex: "^B|^A", $options: "i" } }, "ab"],
    ["SDK の startsWith", { title: { $regex: "^\\Qapp\\E" } }, "a"],
    ["配列の要素", { tags: { $regex: "^x$" } }, "ae"],
    ["objectId", { objectId: { $regex: "[bc]" } }, "bc"],
    ["他の条件との AND", { title: { $regex: "a" }, score: 1 }, "a"],
    [
      "$or の中で他の条件と混在",
      { $or: [{ title: { $regex: "^app" } }, { score: 100 }] },
      "ac",
    ],
    [
      "$nor の中",
      { $nor: [{ title: { $regex: "an" } }, { score: 1 }] },
      "cdef",
    ],
    [
      "$nor の中の objectId",
      { $nor: [{ objectId: { $regex: "a" } }] },
      "bcdef",
    ],
    ["二重否定", { $nor: [{ $nor: [{ title: { $regex: "an" } }] }] }, "b"],
  ])("%s", async (_, where, expected) => {
    expect(await find(where)).toBe(expected);
  });

  it("$regex があるときだけ postFilter を返す", () => {
    expect(compileWhere({ title: "a" })).not.toHaveProperty("postFilter");
    expect(compileWhere({ title: { $regex: "a" } }).postFilter).toBeTypeOf(
      "function",
    );
  });
});

describe("$within.$box", () => {
  // 南西 (35, 139)、北東 (36, 140) の範囲を基準にする
  const PLACES: Record<string, unknown> = {
    a: { at: geo(35.5, 139.5) },
    b: { at: geo(35, 139) },
    c: { at: geo(36, 140) },
    d: { at: geo(34.999, 139.5) },
    e: { at: geo(36.001, 139.5) },
    f: { at: geo(35.5, 138.999) },
    g: { at: geo(35.5, 140.001) },
    h: { at: geo(-35.5, -139.5) },
    i: { at: geo(0, 179) },
    j: { at: geo(0, -179) },
    k: { at: [geo(0, 0), geo(35.5, 139.5)] },
    l: { place: { at: geo(35.5, 139.5) } },
    // GeoPoint でない値と、値なし
    m: { at: { latitude: 35.5, longitude: 139.5 } },
    n: { at: "35.5,139.5" },
    o: { at: null },
    p: {},
  };

  beforeAll(async () => {
    for (const sheetName of ["Place", "OtherPlace"]) {
      for (const [index, [key, data]] of Object.entries(PLACES).entries()) {
        await db.insert(cacheRows).values({
          sheetName,
          objectId: sheetName === "Place" ? key : `other-${key}`,
          rowNumber: index + 3,
          data: data as Record<string, unknown>,
          createdAt: at(0),
          updatedAt: at(0),
        });
      }
    }
  });

  const tokyo = box(geo(35, 139), geo(36, 140));

  it.each<[string, Record<string, unknown>, string]>([
    ["範囲内と境界上", { at: tokyo }, "abck"],
    ["負の座標", { at: box(geo(-36, -140), geo(-35, -139)) }, "h"],
    ["全世界", { at: box(geo(-90, -180), geo(90, 180)) }, "abcdefghijk"],
    ["1 点だけの範囲", { at: box(geo(35, 139), geo(35, 139)) }, "b"],
    ["経度が逆（日付変更線）", { at: box(geo(-1, 178), geo(1, -178)) }, ""],
    ["緯度が逆", { at: box(geo(36, 139), geo(35, 140)) }, ""],
    [
      "日付変更線をまたぐ範囲は 2 つに分ける",
      {
        $or: [
          { at: box(geo(-1, 178), geo(1, 180)) },
          { at: box(geo(-1, -180), geo(1, -178)) },
        ],
      },
      "ij",
    ],
    ["ドット区切りのパス", { "place.at": tokyo }, "l"],
    ["他の演算子と併用", { at: { ...tokyo, $exists: true } }, "abck"],
    ["他のフィールドとの AND", { at: tokyo, objectId: "a" }, "a"],
    ["$nor は値なしにも一致", { $nor: [{ at: tokyo }] }, "defghijlmnop"],
  ])("%s", async (_, where, expected) => {
    const { sql: condition, postFilter } = compileWhere(where);
    expect(postFilter).toBeUndefined();
    expect(ids(await queryCacheRows(db, "Place", { where: condition }))).toBe(
      expected,
    );

    // 常に真の $regex を足して、JavaScript だけの評価とも比べる
    const js = compileWhere({
      $and: [where, { objectId: { $regex: "" } }],
    }).postFilter;
    if (!js) throw new Error("postFilter がありません");
    expect(ids((await queryCacheRows(db, "Place")).filter(js))).toBe(expected);
  });

  it.each<[string, unknown]>([
    ["空", {}],
    ["null", null],
    ["配列", []],
    ["$box が配列でない", { $box: {} }],
    ["1 点", { $box: [geo(0, 0)] }],
    ["3 点", { $box: [geo(0, 0), geo(1, 1), geo(2, 2)] }],
    ["GeoPoint でない", { $box: [geo(0, 0), pointer("A", "b")] }],
    ["__type なし", { $box: [geo(0, 0), { latitude: 1, longitude: 1 }] }],
    [
      "数値の組",
      {
        $box: [
          [0, 0],
          [1, 1],
        ],
      },
    ],
    ["緯度が文字列", { $box: [geo(0, 0), { ...geo(1, 1), latitude: "1" }] }],
    ["緯度が 90 を超える", { $box: [geo(0, 0), geo(90.1, 0)] }],
    ["緯度が -90 未満", { $box: [geo(-90.1, 0), geo(0, 0)] }],
    ["経度が 180 を超える", { $box: [geo(0, 0), geo(0, 180.1)] }],
    ["経度が -180 未満", { $box: [geo(0, -180.1), geo(0, 0)] }],
    ["NaN", { $box: [geo(NaN, 0), geo(0, 0)] }],
    ["余分なキー", { $box: [geo(0, 0), geo(1, 1)], extra: 1 }],
  ])("不正な値は 102: %s", (_, value) => {
    expect(thrownBy({ at: { $within: value } })).toMatchObject({
      code: 102,
      message: "Invalid value for $within: at",
    });
  });

  it.each(["objectId", "createdAt", "updatedAt"])(
    "専用の列 %s には使えない",
    (name) => {
      expect(thrownBy({ [name]: tokyo })).toMatchObject({ code: 102 });
    },
  );

  it.each<[string, unknown]>([
    ["$box 以外", { $polygon: [] }],
    ["配列の中", [{ $polygon: [] }]],
    ["$box と併用", { $box: [geo(0, 0), geo(1, 1)], $polygon: [] }],
    ["GeoPoint の中", { $box: [geo(0, 0), { ...geo(1, 1), $polygon: 1 }] }],
  ])("知らない演算子は名前を示して 102: %s", (_, value) => {
    expect(thrownBy({ at: { $within: value } })).toMatchObject({
      code: 102,
      message: "Unsupported query operator: $polygon",
    });
  });
});

describe("$nearSphere と $geoWithin", () => {
  const PLACES: Record<string, unknown> = {
    a: geo(35.6812, 139.7671), // 東京
    b: geo(34.7025, 135.4959), // 大阪（東京から約 403 km）
    c: geo(43.0687, 141.3508), // 札幌（東京から約 832 km）
    d: geo(0, 179.5),
    e: geo(0, -179.5),
    f: geo(89.5, 0),
    g: geo(89.5, 180),
    h: [geo(-35, -40), geo(35.6812, 139.8)],
    // GeoPoint でない値と、値なし
    i: { latitude: 35.6812, longitude: 139.7671 },
    j: "35.6812,139.7671",
    k: undefined,
  };
  const tokyo = geo(35.6812, 139.7671);
  const sphere = (...value: unknown[]) => ({
    at: { $geoWithin: { $centerSphere: value } },
  });
  const polygon = (...vertices: unknown[]) => ({
    at: { $geoWithin: { $polygon: vertices } },
  });

  beforeAll(async () => {
    for (const [index, [objectId, value]] of Object.entries(PLACES).entries()) {
      await db.insert(cacheRows).values({
        sheetName: "Geo",
        objectId,
        rowNumber: index + 3,
        data: value === undefined ? {} : { at: value },
        createdAt: at(0),
        updatedAt: at(0),
      });
    }
  });

  async function search(where: unknown) {
    const { sql: condition, postFilter } = compileWhere(where);
    if (!postFilter) throw new Error("postFilter がありません");
    const rows = await queryCacheRows(db, "Geo", { where: condition });
    const all = await queryCacheRows(db, "Geo");
    // SQL の候補が、JavaScript で一致する行を取りこぼさない
    expect(ids(rows.filter(postFilter))).toBe(ids(all.filter(postFilter)));
    return { candidates: ids(rows), found: ids(rows.filter(postFilter)) };
  }

  it.each<[string, unknown, string, string]>([
    [
      "上限なしは GeoPoint のある行すべて",
      { at: { $nearSphere: tokyo } },
      "abcdefgh",
      "abcdefgh",
    ],
    [
      "$maxDistanceInKilometers",
      { at: { $nearSphere: tokyo, $maxDistanceInKilometers: 410 } },
      "abh",
      "abh",
    ],
    [
      "$maxDistanceInMiles",
      { at: { $nearSphere: tokyo, $maxDistanceInMiles: 240 } },
      "abh",
      "ah",
    ],
    [
      "$maxDistance はラジアン",
      { at: { $nearSphere: tokyo, $maxDistance: 410 / 6371 } },
      "abh",
      "abh",
    ],
    [
      "$maxDistanceInRadians",
      { at: { $maxDistanceInRadians: 390 / 6371, $nearSphere: tokyo } },
      "abh",
      "ah",
    ],
    [
      "距離 0 は同じ地点だけ",
      { at: { $nearSphere: tokyo, $maxDistance: 0 } },
      "a",
      "a",
    ],
    [
      "日付変更線をまたぐ（東側の中心）",
      { at: { $nearSphere: geo(0, 179.9), $maxDistanceInKilometers: 100 } },
      "de",
      "de",
    ],
    [
      "日付変更線をまたぐ（西側の中心）",
      sphere(geo(0, -179.9), 100 / 6371),
      "de",
      "de",
    ],
    ["極を含む", sphere(geo(89.9, 90), 0.02), "fg", "fg"],
    [
      "$centerSphere は [経度, 緯度] も受け付ける",
      sphere([139.7671, 35.6812], 0.01),
      "ah",
      "ah",
    ],
    [
      "他のフィールドとの AND",
      { at: { $nearSphere: tokyo }, objectId: { $in: ["b", "k"] } },
      "b",
      "b",
    ],
    [
      "$and の中の $nearSphere",
      { $and: [{ at: { $nearSphere: tokyo } }] },
      "abcdefgh",
      "abcdefgh",
    ],
    [
      "$polygon は外接する範囲から正確に絞る",
      polygon(geo(34, 135), geo(36, 140), geo(34, 140)),
      "abh",
      "ah",
    ],
    [
      "$polygon の内側",
      polygon(geo(34, 135), geo(36, 135), geo(36, 140), geo(34, 140)),
      "abh",
      "abh",
    ],
    [
      "$polygon は [経度, 緯度] も受け付ける",
      polygon([135, 34], [136, 34], [136, 36]),
      "b",
      "b",
    ],
    [
      "$polygon は日付変更線をまたがない",
      polygon(geo(-1, 179), geo(1, 179), geo(1, -179), geo(-1, -179)),
      "",
      "",
    ],
    [
      "$or",
      { $or: [sphere(geo(0, 179.5), 0.001), { objectId: "k" }] },
      "dk",
      "dk",
    ],
    [
      "$nor の中では SQL で絞らない",
      { $nor: [sphere(tokyo, 390 / 6371)] },
      "abcdefghijk",
      "bcdefgijk",
    ],
    [
      "二重否定では絞る",
      { $nor: [{ $nor: [sphere(tokyo, 390 / 6371)] }] },
      "abh",
      "ah",
    ],
  ])("%s", async (_, where, candidates, found) => {
    expect(await search(where)).toEqual({ candidates, found });
  });

  it("近い順に並べ、同じ距離なら元の順序を保つ", async () => {
    const rows = await queryCacheRows(db, "Geo");
    const near = compileWhere({ at: { $nearSphere: geo(0, 180) } });
    if (!near.distanceSort) throw new Error("distanceSort がありません");
    // d と e は等距離。h は最も近い要素で比べ、GeoPoint の無い行は末尾
    expect(ids(sortByDistance(rows, near.distanceSort))).toBe("dehabcgfijk");
    expect(ids(sortByDistance(rows.toReversed(), near.distanceSort))).toBe(
      "edhabcgfkji",
    );
  });

  it("$nearSphere が無ければ distanceSort を返さない", () => {
    expect(compileWhere(sphere(tokyo, 1))).not.toHaveProperty("distanceSort");
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["中心が無い", { $nearSphere: null }, "Invalid value for $nearSphere: at"],
    [
      "中心が配列",
      { $nearSphere: [139, 35] },
      "Invalid value for $nearSphere: at",
    ],
    [
      "緯度が範囲外",
      { $nearSphere: geo(91, 0) },
      "Invalid value for $nearSphere: at",
    ],
    [
      "負の距離",
      { $nearSphere: tokyo, $maxDistance: -1 },
      "Invalid value for $maxDistance: at",
    ],
    [
      "距離が文字列",
      { $nearSphere: tokyo, $maxDistanceInMiles: "1" },
      "Invalid value for $maxDistanceInMiles: at",
    ],
    [
      "距離の中の演算子",
      { $nearSphere: tokyo, $maxDistance: { $foo: 1 } },
      "Unsupported query operator: $foo",
    ],
    [
      "距離だけ",
      { $maxDistanceInKilometers: 1 },
      "$maxDistanceInKilometers requires $nearSphere: at",
    ],
    [
      "複数の距離",
      { $nearSphere: tokyo, $maxDistance: 1, $maxDistanceInMiles: 1 },
      "Only one maximum distance can be specified: at",
    ],
    ["$geoWithin が空", { $geoWithin: {} }, "Invalid value for $geoWithin: at"],
    [
      "$geoWithin が配列",
      { $geoWithin: [] },
      "Invalid value for $geoWithin: at",
    ],
    [
      "図形でないキー",
      { $geoWithin: { constructor: [] } },
      "Invalid value for $geoWithin: at",
    ],
    [
      "$geoWithin の $box",
      { $geoWithin: { $box: [geo(0, 0), geo(1, 1)] } },
      "Unsupported query operator: $box",
    ],
    [
      "2 つの図形",
      {
        $geoWithin: {
          $centerSphere: [tokyo, 1],
          $polygon: [tokyo, tokyo, tokyo],
        },
      },
      "Invalid value for $geoWithin: at",
    ],
    [
      "頂点が 2 つ",
      { $geoWithin: { $polygon: [geo(0, 0), geo(1, 1)] } },
      "Invalid value for $geoWithin: at",
    ],
    [
      "頂点が不正",
      { $geoWithin: { $polygon: [geo(0, 0), geo(1, 1), [0, 91]] } },
      "Invalid value for $geoWithin: at",
    ],
    [
      "Polygon 型",
      { $geoWithin: { $polygon: { __type: "Polygon", coordinates: [] } } },
      "Invalid value for $geoWithin: at",
    ],
    [
      "半径が無い",
      { $geoWithin: { $centerSphere: [tokyo] } },
      "Invalid value for $geoWithin: at",
    ],
    [
      "半径が負",
      { $geoWithin: { $centerSphere: [tokyo, -0.1] } },
      "Invalid value for $geoWithin: at",
    ],
    [
      "座標の中の演算子",
      { $geoWithin: { $centerSphere: [{ ...tokyo, $foo: 1 }, 1] } },
      "Unsupported query operator: $foo",
    ],
  ])("不正な値は 102: %s", (_, value, message) => {
    expect(thrownBy({ at: value })).toMatchObject({ code: 102, message });
  });

  it.each<[string, unknown, string]>([
    [
      "$or の中",
      { $or: [{ at: { $nearSphere: tokyo } }] },
      "$nearSphere cannot be used inside $or or $nor: at",
    ],
    [
      "$nor の中の $and",
      { $nor: [{ $and: [{ at: { $nearSphere: tokyo } }] }] },
      "$nearSphere cannot be used inside $or or $nor: at",
    ],
    [
      "2 回",
      { at: { $nearSphere: tokyo }, home: { $nearSphere: tokyo } },
      "$nearSphere can be used only once.",
    ],
    [
      "専用の列",
      { createdAt: { $nearSphere: tokyo } },
      "Invalid value for $nearSphere: createdAt",
    ],
    [
      "専用の列の $geoWithin",
      { objectId: { $geoWithin: { $centerSphere: [tokyo, 1] } } },
      "Invalid value for $geoWithin: objectId",
    ],
  ])("使えない位置は 102: %s", (_, where, message) => {
    expect(thrownBy(where)).toMatchObject({ code: 102, message });
  });
});

describe("生成する SQL", () => {
  const elements = (path: string) =>
    `json_each(CASE json_type("cache_rows"."data", '${path}') WHEN 'array' THEN json_extract("cache_rows"."data", '${path}') ELSE json_array("cache_rows"."data" -> '${path}') END) AS e`;

  it.each<[string, unknown, string, unknown[]]>([
    ["空", {}, "1", []],
    [
      "等価",
      { title: "x' OR 1=1" },
      `EXISTS (SELECT 1 FROM ${elements('$."title"')} WHERE ((e.type = 'text' AND e.value = ?)))`,
      ["x' OR 1=1"],
    ],
    [
      "比較",
      { "a.b": { $lt: 3 } },
      `EXISTS (SELECT 1 FROM ${elements('$."a"."b"')} WHERE e.type IN ('integer', 'real') AND e.value < ?)`,
      [3],
    ],
    [
      "$within.$box",
      { at: box(geo(35, 139), geo(36, 140)) },
      `EXISTS (SELECT 1 FROM ${elements('$."at"')} WHERE CASE WHEN e.type = 'object' THEN json_extract(e.value, '$."__type"') = 'GeoPoint' AND json_extract(e.value, '$."latitude"') BETWEEN ? AND ? AND json_extract(e.value, '$."longitude"') BETWEEN ? AND ? ELSE 0 END)`,
      [35, 36, 139, 140],
    ],
    [
      "日付変更線をまたぐ円は経度を 2 つに分ける",
      { at: { $nearSphere: geo(0, 180), $maxDistance: Math.PI / 4 } },
      `EXISTS (SELECT 1 FROM ${elements('$."at"')} WHERE CASE WHEN e.type = 'object' THEN json_extract(e.value, '$."__type"') = 'GeoPoint' AND json_extract(e.value, '$."latitude"') BETWEEN ? AND ? AND (json_extract(e.value, '$."longitude"') BETWEEN ? AND ? OR json_extract(e.value, '$."longitude"') BETWEEN ? AND ?) ELSE 0 END)`,
      [-45, 45, 135, 180, -180, -135].map((degrees): unknown =>
        Math.abs(degrees) === 180 ? degrees : expect.closeTo(degrees, 4),
      ),
    ],
    [
      "$exists: false",
      { a: { $exists: false } },
      `NOT (json_type("cache_rows"."data", '$."a"') IS NOT NULL)`,
      [],
    ],
    [
      "専用の列",
      { objectId: { $nin: ["a", "b"] } },
      `NOT ("cache_rows"."object_id" IN (SELECT value FROM json_each(?)))`,
      ['["a","b"]'],
    ],
    [
      "$or は and() と結合できるよう括弧で囲む",
      { $or: [{ objectId: "a" }, { updatedAt: "2026-01-01" }] },
      `("cache_rows"."object_id" = ? OR "cache_rows"."updated_at" = ?)`,
      ["a", "2026-01-01T00:00:00.000Z"],
    ],
    [
      "パスの引用符",
      { "a'b": { $exists: true } },
      `json_type("cache_rows"."data", '$."a''b"') IS NOT NULL`,
      [],
    ],
  ])("%s", (_, where, expected, params) => {
    expect(toSql(where)).toEqual({ sql: expected, params });
  });

  it("dataColumn で列を変えられる", () => {
    expect(toSql({ a: { $exists: true } }, "payload").sql).toBe(
      `json_type("payload", '$."a"') IS NOT NULL`,
    );
  });
});

describe("不正な where は 102", () => {
  const nested = (depth: number): unknown =>
    depth === 0 ? {} : { $and: [nested(depth - 1)] };

  it.each<[string, unknown]>([
    ["undefined", undefined],
    ["null", null],
    ["配列", []],
    ["文字列", "{}"],
    ["オブジェクトの等価", { a: { b: 1 } }],
    ["空のオブジェクト", { a: {} }],
    ["配列の等価", { a: [1] }],
    [
      "GeoPoint の等価",
      { a: { __type: "GeoPoint", latitude: 1, longitude: 1 } },
    ],
    ["不正な Date", { a: date("yesterday") }],
    ["不完全な Pointer", { a: { __type: "Pointer", className: "A" } }],
    ["有限でない数値", { a: Infinity }],
    ["演算子と通常のキーの混在", { a: { $gt: 1, b: 2 } }],
    ["$lt に真偽値", { a: { $lt: true } }],
    ["$lt に null", { a: { $lt: null } }],
    ["$gt に Pointer", { a: { $gt: pointer("A", "b") } }],
    ["$in が配列でない", { a: { $in: "x" } }],
    ["$in の要素が不正", { a: { $in: [{ b: 1 }] } }],
    ["$all が配列でない", { a: { $all: 1 } }],
    ["$exists が真偽値でない", { a: { $exists: 1 } }],
    ["$regex が文字列でない", { a: { $regex: 1 } }],
    ["不正な正規表現", { a: { $regex: "(" } }],
    ["不正な $options", { a: { $regex: "a", $options: "g" } }],
    ["$regex の無い $options", { a: { $options: "i" } }],
    ["$or が配列でない", { $or: {} }],
    ["空の $or", { $or: [] }],
    ["$or の要素が不正", { $or: [1] }],
    ["objectId に数値", { objectId: 1 }],
    ["createdAt に数値", { createdAt: { $gt: 1 } }],
    ["createdAt に日時でない文字列", { createdAt: "x" }],
    ["空のフィールド名", { "": 1 }],
    ["空の区切り", { "a..b": 1 }],
    ["パスの引用を壊す名前", { 'a"b': 1 }],
    ["バックスラッシュ", { "a\\b": 1 }],
    ["制御文字", { "a\nb": 1 }],
    ["__proto__", JSON.parse('{"__proto__": 1}')],
    ["_password_hash", { _password_hash: { $regex: "^p" } }],
    ["ACL カラム", { _public_read: true }],
    ["条件が多すぎる", { a: { $all: Array.from({ length: 51 }, () => 1) } }],
    ["入れ子が深すぎる", nested(1000)],
    [
      "バインドする値が多すぎる",
      {
        $or: Array.from({ length: 24 }, () => ({
          a: { $in: [1, "a", date("2026-01-01"), pointer("A", "b")] },
        })),
      },
    ],
    ...["$select", "$dontSelect", "$inQuery", "$notInQuery", "$unknown"].map(
      (op): [string, unknown] => [op, { a: { [op]: {} } }],
    ),
  ])("%s", (_, where) => {
    let error: unknown;
    try {
      compileWhere(where);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ code: 102, status: 400 });
  });

  it("未対応の演算子の名前だけを伝え、値は含めない", () => {
    expect(() => compileWhere({ a: { $unknown: "secret" } })).toThrow(
      /^Unsupported query operator: \$unknown$/,
    );
    expect(() => compileWhere({ a: { $lt: ["secret"] } })).toThrow(
      /^Invalid value for \$lt: a$/,
    );
  });
});

describe("対応しない演算子は 102", () => {
  it("一覧とメッセージ", () => {
    expect(UNSUPPORTED_WHERE_OPERATORS).toEqual({
      $relatedTo:
        "$relatedTo is not supported (Relation is planned for a later phase).",
      $text:
        "$text is not supported (full-text search is planned for a later phase).",
      $containedBy: "$containedBy is not supported.",
      $geoIntersects:
        "$geoIntersects is not supported (there is no Polygon column type).",
      $eq: "$eq is not supported (specify the value directly instead).",
    });
  });

  describe.each([
    ...Object.entries(UNSUPPORTED_WHERE_OPERATORS),
    ["$unknown", "Unsupported query operator: $unknown"],
    ["$toString", "Unsupported query operator: $toString"],
  ])("%s", (operator, message) => {
    const condition = { [operator]: "secret" };

    it.each<[string, unknown]>([
      ["最上位", condition],
      ["フィールド", { a: condition }],
      ["他の演算子と併用", { a: { $gt: 1, ...condition } }],
      ["$or の中の最上位", { $or: [{ a: 1 }, condition] }],
      ["$or の中のフィールド", { $or: [{ a: 1 }, { a: condition }] }],
      ["$and / $nor の入れ子", { $and: [{ $nor: [{ a: condition }] }] }],
      ["$ne の値", { a: { $ne: condition } }],
      ["$in の要素", { a: { $in: [1, condition] } }],
      ["$in の値", { a: { $in: condition } }],
      ["$exists の値", { a: { $exists: condition } }],
      ["$regex の値", { a: { $regex: condition } }],
      ["$options の値", { a: { $regex: "a", $options: condition } }],
      ["$or の値", { $or: condition }],
      ["オブジェクトの中", { a: { b: { c: [condition] } } }],
      ["Pointer の中", { a: { $ne: { ...pointer("A", "b"), ...condition } } }],
    ])("%s", (_, where) => {
      const error = thrownBy(where);
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ code: 102, status: 400, message });
    });
  });

  it("深い入れ子の値でもスタックを使い切らない", () => {
    let value: unknown = { $text: 1 };
    for (let i = 0; i < 100_000; i += 1) value = [value];
    expect(thrownBy({ a: value })).toMatchObject({
      code: 102,
      message: UNSUPPORTED_WHERE_OPERATORS.$text,
    });
  });

  it("文字列の値としての演算子名は拒否しない", () => {
    expect(thrownBy({ a: { $in: ["$text", "$relatedTo"] } })).toBeUndefined();
  });
});
