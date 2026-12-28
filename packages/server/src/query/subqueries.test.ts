import { env } from "cloudflare:workers";
import { and, asc, eq, type SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import type { CacheContext } from "../cache/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets } from "../db/schema.ts";
import { invalidClassName } from "../errors/index.ts";
import {
  assertSearchableUserWhere,
  rewriteSubqueries,
  type SubqueryContext,
} from "./subqueries.ts";
import { compileWhere } from "./where.ts";

const db = createDb(env.DB);
const NOW = "2026-12-28T00:00:00.000Z";
const pointer = (className: string, objectId: string) => ({
  __type: "Pointer",
  className,
  objectId,
});
const date = (iso: string) => ({ __type: "Date", iso });

type Rows = Record<string, Record<string, unknown>>;
const POSTS: Rows = {
  p1: { title: "red", likes: 10, author: pointer("_User", "u1") },
  p2: { title: "blue", likes: 5, author: pointer("_User", "u2") },
  // 読み取り権限なし
  p3: { title: "secret", likes: 10, author: pointer("_User", "u1") },
  p4: { title: "red", likes: 1, tags: ["x"], due: date(NOW) },
};
const COMMENTS: Rows = {
  c1: { post: pointer("Post", "p1"), word: "red", refId: "p1" },
  c2: { post: pointer("Post", "p2"), word: "blue", refId: 5 },
  c3: { post: pointer("Post", "p3"), word: "secret", refId: "p3" },
  // クラスが違う Pointer と、値なし
  c4: { post: pointer("Other", "p1"), word: "x", at: date(NOW) },
  c5: { word: null },
};
const USERS: Rows = {
  u1: { username: "alice", email: "alice@example.com" },
  u2: { username: "bob", email: "bob@example.com" },
};

async function seed(sheetName: string, rows: Rows) {
  await db.insert(cacheSheets).values({
    sheetName,
    columns: [],
    fetchedAt: 0,
    expiresAt: 9_999_999_999,
    rowCount: 100,
  });
  for (const [index, [objectId, data]] of Object.entries(rows).entries()) {
    await db.insert(cacheRows).values({
      sheetName,
      objectId,
      rowNumber: index + 3,
      data,
      publicRead: objectId !== "p3",
      createdAt: NOW,
      updatedAt: NOW,
    });
  }
}

beforeEach(async () => {
  await db.delete(cacheRows);
  await db.delete(cacheSheets);
  await seed("Post", POSTS);
  await seed("Comment", COMMENTS);
  await seed("_Users", USERS);
});

const publicOnly = () => eq(cacheRows.publicRead, true);

function context(overrides: Partial<SubqueryContext> = {}) {
  const { client } = fakeClient({ Post: sheet() });
  const cacheCtx: CacheContext = {
    db,
    env: {},
    getSheetsClient: () => client,
    waitUntil: () => {},
  };
  return {
    cacheCtx,
    sheetNameOf: (name) => {
      if (name === "_User") return "_Users";
      if (name.startsWith("_")) throw invalidClassName();
      return name;
    },
    aclSqlFor: vi.fn<(className: string) => SQL | undefined>(publicOnly),
    limitMax: 10,
    ...overrides,
  } satisfies SubqueryContext;
}

async function find(where: unknown, ctx = context(), sheetName = "Comment") {
  const compiled = compileWhere(await rewriteSubqueries(where, ctx));
  const rows = await db
    .select()
    .from(cacheRows)
    .where(and(eq(cacheRows.sheetName, sheetName), compiled.sql))
    .orderBy(asc(cacheRows.rowNumber));
  return rows.map(({ objectId }) => objectId).join(" ");
}

const master = () => context({ aclSqlFor: () => undefined });
const inPost = (where: unknown) => ({ className: "Post", where });
const select = (key: string, where: unknown = {}) => ({
  query: inPost(where),
  key,
});

describe("$inQuery / $notInQuery", () => {
  it.each([
    ["$inQuery", "c1"],
    // クラスの違う Pointer と、値の無い行にも一致する
    ["$notInQuery", "c2 c3 c4 c5"],
  ])("%s", async (operator, expected) => {
    expect(await find({ post: { [operator]: inPost({ title: "red" }) } })).toBe(
      expected,
    );
  });

  it("一致する行が無ければ $in は 0 件、$nin は全件になる", async () => {
    const query = inPost({ title: "none" });
    expect(await find({ post: { $inQuery: query } })).toBe("");
    expect(await find({ post: { $notInQuery: query } })).toBe("c1 c2 c3 c4 c5");
  });

  it("サブクエリの $regex は絞り込んだ後の行だけを使う", async () => {
    expect(
      await find({ post: { $inQuery: inPost({ title: { $regex: "^b" } }) } }),
    ).toBe("c2");
  });

  it("組み込みクラスは、Pointer のクラス名を保ったままシートを読む", async () => {
    const query = { className: "_User", where: { username: "bob" } };
    expect(await find({ author: { $inQuery: query } }, context(), "Post")).toBe(
      "p2",
    );
  });
});

describe("$select / $dontSelect", () => {
  it.each([
    ["$select", "c1 c2"],
    ["$dontSelect", "c3 c4 c5"],
  ])("%s", async (operator, expected) => {
    expect(await find({ word: { [operator]: select("title") } })).toBe(
      expected,
    );
  });

  it("重複・値なし・比べられない値を除く", async () => {
    const rewrite = (key: string) =>
      rewriteSubqueries({ word: { $dontSelect: select(key) } }, context());

    expect(await rewrite("title")).toEqual({ word: { $nin: ["red", "blue"] } });
    expect(await rewrite("tags")).toEqual({ word: { $nin: [] } });
    expect(await rewrite("due")).toEqual({ word: { $nin: [date(NOW)] } });
    expect(await rewrite("createdAt")).toEqual({ word: { $nin: [date(NOW)] } });
  });

  it("専用の列とも比べられ、型の合わない値は無視する", async () => {
    const where = {
      objectId: {
        $select: { query: { className: "Comment" }, key: "refId" },
      },
    };
    expect(await find(where, context(), "Post")).toBe("p1 p3");
    expect(await find({ refId: { $select: select("objectId") } })).toBe("c1");
    expect(await find({ at: { $select: select("updatedAt") } })).toBe("c4");
  });
});

describe("組み合わせ", () => {
  it("$or / $and / $nor の中でも展開する", async () => {
    const red = { post: { $inQuery: inPost({ title: "red" }) } };
    const blue = { word: { $select: select("title", { likes: 5 }) } };
    expect(await find({ $or: [red, blue] })).toBe("c1 c2");
    expect(await find({ $nor: [{ $or: [red, blue] }] })).toBe("c3 c4 c5");
    expect(await find({ $and: [red, blue] })).toBe("");
  });

  it("ほかの演算子を残し、既存の $in / $nin には値を加える", async () => {
    const where = {
      word: {
        $in: ["x"],
        $select: select("title"),
        $ne: "blue",
        $dontSelect: select("title", { likes: 1 }),
        $nin: ["y"],
      },
    };
    const before = structuredClone(where);

    expect(await rewriteSubqueries(where, context())).toEqual({
      word: { $in: ["x", "red", "blue"], $ne: "blue", $nin: ["red", "y"] },
    });
    expect(where).toEqual(before);
  });

  it("サブクエリの中のサブクエリは 2 段まで", async () => {
    const byAuthor = (username: unknown) =>
      inPost({ author: { $inQuery: { className: "_User", where: username } } });
    expect(
      await find({ post: { $inQuery: byAuthor({ username: "alice" }) } }),
    ).toBe("c1");

    const third = { username: { $select: select("title") } };
    await expect(
      find({ post: { $inQuery: byAuthor(third) } }),
    ).rejects.toMatchObject({ code: 102 });
  });

  it("サブクエリの無い where はそのまま返す", async () => {
    const where = JSON.parse(
      '{"a":1,"__proto__":{"$ne":1},"$or":[1]}',
    ) as object;
    expect(JSON.stringify(await rewriteSubqueries(where, context()))).toBe(
      JSON.stringify(where),
    );
    expect(await rewriteSubqueries("x", context())).toBe("x");
    expect(await rewriteSubqueries({ $or: 1 }, context())).toEqual({ $or: 1 });
  });
});

describe("ACL", () => {
  it("読めない行を、入れ子も含めてサブクエリの結果から除く", async () => {
    const where = { post: { $inQuery: inPost({ likes: 10 }) } };
    const ctx = context();

    expect(await find(where, ctx)).toBe("c1");
    expect(ctx.aclSqlFor).toHaveBeenCalledExactlyOnceWith("Post");
    expect(await find(where, master())).toBe("c1 c3");
  });

  it("_Users の email と authData は、マスターキー以外では使えない", async () => {
    const byEmail = {
      author: {
        $inQuery: {
          className: "_User",
          where: { $or: [{ email: "bob@example.com" }] },
        },
      },
    };
    const byKey = {
      title: { $select: { query: { className: "_User" }, key: "email" } },
    };
    for (const where of [byEmail, byKey]) {
      await expect(find(where)).rejects.toMatchObject({ code: 102 });
    }
    expect(await find(byEmail, master(), "Post")).toBe("p2");
    expect(await find(byKey, master(), "Post")).toBe("");
    expect(() => {
      assertSearchableUserWhere({ "authData.auth0.id": "x" });
    }).toThrow("Invalid field name: authData.auth0.id");
    expect(() => {
      assertSearchableUserWhere({ username: "x", $or: 1 });
    }).not.toThrow();
  });
});

describe("存在しないクラス", () => {
  it("空の結果として扱う", async () => {
    const query = { className: "None", where: {} };
    expect(await find({ post: { $inQuery: query } })).toBe("");
    expect(await find({ word: { $dontSelect: { query, key: "a" } } })).toBe(
      "c1 c2 c3 c4 c5",
    );
  });

  it("使えない名前は 103", async () => {
    const query = { className: "_Session", where: {} };
    await expect(find({ post: { $inQuery: query } })).rejects.toMatchObject({
      code: 103,
    });
  });
});

describe("上限", () => {
  it("一致する行が limitMax を超えたら切り詰めずに 102", async () => {
    const where = { post: { $notInQuery: inPost({}) } };
    expect(await find(where, context({ limitMax: 3 }))).toBe("c3 c4 c5");
    await expect(find(where, context({ limitMax: 2 }))).rejects.toMatchObject({
      code: 102,
    });
  });

  it("候補が D1 のバインド変数の上限を超えても検索できる", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 150 }, (_, i) => [`m${String(i)}`, { n: i }]),
    );
    await seed("Many", many);
    // 100 件目より後の候補とだけ一致する行
    await seed("Tail", { t1: { n: 149, ref: pointer("Many", "m149") } });
    const ctx = context({ limitMax: 1000 });
    const query = { className: "Many", where: {} };
    const tail = (where: unknown) => find(where, ctx, "Tail");
    expect(await tail({ n: { $select: { query, key: "n" } } })).toBe("t1");
    expect(await tail({ n: { $dontSelect: { query, key: "n" } } })).toBe("");
    expect(await tail({ ref: { $inQuery: query } })).toBe("t1");
    expect(await tail({ ref: { $notInQuery: query } })).toBe("");
  });

  it("サブクエリは 10 個まで", async () => {
    const or = (length: number) => ({
      $or: Array.from({ length }, () => ({
        post: { $inQuery: inPost({ title: "red" }) },
      })),
    });
    expect(await find(or(10))).toBe("c1");
    await expect(find(or(11))).rejects.toThrow("too many subqueries");
  });

  it("条件の数はサブクエリごとに数える", async () => {
    const query = inPost({ $or: Array(40).fill({ title: "red" }) });
    const where = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [
        `f${String(i)}`,
        { $notInQuery: inPost({ $or: Array(24).fill({ title: "red" }) }) },
      ]),
    );
    expect(await find(where)).toBe("c1 c2 c3 c4 c5");
    // compileWhere() の上限（50）は、サブクエリにもそのまま働く
    await expect(find({ post: { $inQuery: query } })).rejects.toThrow(
      "too many conditions",
    );
  });

  it("論理演算子の入れ子が深すぎれば 102", async () => {
    let where: unknown = {};
    for (let i = 0; i < 300; i += 1) where = { $or: [where] };
    await expect(find(where)).rejects.toThrow("too many conditions");
  });
});

describe("不正な形式は 102", () => {
  it.each([
    [{ post: { $inQuery: 1 } }],
    [{ post: { $inQuery: { where: {} } } }],
    [{ post: { $inQuery: { className: "Post" } } }],
    [{ post: { $notInQuery: { className: "Post", where: [] } } }],
    [{ objectId: { $inQuery: inPost({}) } }],
    [{ word: { $select: inPost({}) } }],
    [{ word: { $select: { query: inPost({}) } } }],
    [{ word: { $dontSelect: { query: { where: {} }, key: "title" } } }],
    [{ word: { $select: select("_password_hash") } }],
    [{ _secret: { $select: select("title") } }],
    [{ post: { $inQuery: inPost({ title: { $foo: 1 } }) } }],
    [{ word: { $in: 1, $select: select("title") } }],
  ])("%j", async (where) => {
    await expect(find(where)).rejects.toMatchObject({ code: 102 });
  });
});
