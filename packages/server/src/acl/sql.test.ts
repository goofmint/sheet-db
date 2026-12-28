import { env } from "cloudflare:workers";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { beforeAll, describe, expect, it } from "vitest";
import { type CacheRowQuery, queryCacheRows } from "../cache/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows } from "../db/schema.ts";
import { compileWhere } from "../query/index.ts";
import { canDelete, canRead, canUpdate, type Principal } from "./evaluate.ts";
import { aclReadFilterSql, aclWriteFilterSql } from "./sql.ts";

const db = createDb(env.DB);
const SHEET = "Todo";
const INJECTION = `x"' OR 1=1 --`;

type Row = Partial<typeof cacheRows.$inferInsert>;

const ROWS: Record<string, Row> = {
  none: {},
  public: { publicRead: true },
  user1: { usersRead: ["u1"] },
  users: { usersRead: ["u2", "u1"] },
  user2: { usersRead: ["u2"] },
  admins: { groupsRead: ["Admins"] },
  groups: { groupsRead: ["Editors", "Site Members"] },
  mixed: { publicRead: true, usersRead: ["u1"], groupsRead: ["Admins"] },
  // 主体の種類を取り違えない
  swapped: { usersRead: ["Admins"], groupsRead: ["u1"] },
  // 大文字小文字の違いと部分一致
  similar: { usersRead: ["U1", "u11"], groupsRead: ["admins", "Admins2"] },
  quoted: { usersRead: [INJECTION], groupsRead: [INJECTION] },
  update: { publicUpdate: true },
  updateUser: { usersUpdate: ["u1"] },
  updateGroup: { groupsUpdate: ["Admins"] },
  delete: { publicDelete: true },
  deleteUser: { usersDelete: ["u1"] },
  deleteGroup: { groupsDelete: ["Admins"] },
};

const anonymous: Principal = { isMaster: false, groups: new Set() };
const master: Principal = { isMaster: true, groups: new Set() };
const user = (userObjectId: string, ...groups: string[]): Principal => ({
  isMaster: false,
  userObjectId,
  groups: new Set(groups),
});

const insertRow = (sheetName: string, objectId: string, n: number, row: Row) =>
  db.insert(cacheRows).values({
    sheetName,
    objectId,
    rowNumber: n + 3,
    data: { rank: n },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...row,
  });

beforeAll(async () => {
  for (const [n, [objectId, row]] of Object.entries(ROWS).entries()) {
    await insertRow(SHEET, objectId, n, row);
  }
  await insertRow("Other", "other", 0, { publicRead: true });
});

const find = async (where: SQL | undefined, query: CacheRowQuery = {}) =>
  (await queryCacheRows(db, SHEET, { ...query, where })).map(
    ({ objectId }) => objectId,
  );

const paramsOf = (condition: SQL | undefined) =>
  condition && new SQLiteSyncDialect().sqlToQuery(condition).params;

describe("aclReadFilterSql", () => {
  it("匿名には public の行だけを返す", async () => {
    expect(await find(aclReadFilterSql(anonymous))).toEqual([
      "public",
      "mixed",
    ]);
  });

  it("匿名ならグループが渡されても使わない", async () => {
    const principal = { isMaster: false, groups: new Set(["Admins"]) };
    expect(await find(aclReadFilterSql(principal))).toEqual([
      "public",
      "mixed",
    ]);
  });

  it("グループの無いユーザーには public と自分の行を返す", async () => {
    expect(await find(aclReadFilterSql(user("u1")))).toEqual([
      "public",
      "user1",
      "users",
      "mixed",
    ]);
  });

  it("所属するグループのどれかに許可された行も返す", async () => {
    expect(
      await find(aclReadFilterSql(user("u3", "Admins", "Site Members"))),
    ).toEqual(["public", "admins", "groups", "mixed"]);
  });

  it("引用符や SQL の断片を含む値も完全一致で比べる", async () => {
    expect(await find(aclReadFilterSql(user(INJECTION)))).toEqual([
      "public",
      "mixed",
      "quoted",
    ]);
    expect(await find(aclReadFilterSql(user("u3", INJECTION)))).toEqual([
      "public",
      "mixed",
      "quoted",
    ]);
  });

  it("マスターキーなら絞り込まない", async () => {
    expect(aclReadFilterSql(master)).toBeUndefined();
    expect(aclReadFilterSql({ ...user("u1"), isMaster: true })).toBeUndefined();
    expect(await find(aclReadFilterSql(master))).toEqual(Object.keys(ROWS));
  });

  it("バインド変数はグループの数によらず 2 個まで", () => {
    const names = Array.from({ length: 200 }, (_, i) => `g${String(i)}`);
    expect(paramsOf(aclReadFilterSql(anonymous))).toEqual([]);
    expect(paramsOf(aclReadFilterSql(user("u1")))).toEqual(["u1"]);
    expect(paramsOf(aclReadFilterSql(user("u1", ...names)))).toEqual([
      JSON.stringify(names),
      "u1",
    ]);
  });
});

describe("aclWriteFilterSql", () => {
  it("操作ごとのカラムで判定する", async () => {
    const principal = user("u1", "Admins");
    expect(await find(aclWriteFilterSql(principal, "update"))).toEqual([
      "update",
      "updateUser",
      "updateGroup",
    ]);
    expect(await find(aclWriteFilterSql(principal, "delete"))).toEqual([
      "delete",
      "deleteUser",
      "deleteGroup",
    ]);
    expect(await find(aclWriteFilterSql(anonymous, "update"))).toEqual([
      "update",
    ]);
    expect(aclWriteFilterSql(master, "delete")).toBeUndefined();
  });
});

describe("ACL 評価器との一致", () => {
  it.each([
    ["匿名", anonymous],
    ["マスターキー", master],
    ["ユーザー", user("u1")],
    ["グループに所属するユーザー", user("u2", "Admins", "Editors")],
    ["何も許可されていないユーザー", user("u9", "Nobody")],
  ])("%s", async (_name, principal) => {
    const rows = await queryCacheRows(db, SHEET);
    const allowed = (check: typeof canRead, op: "Read" | "Update" | "Delete") =>
      rows
        .filter((row) => {
          const key = op.toLowerCase() as Lowercase<typeof op>;
          return check(
            {
              [`_public_${key}`]: row[`public${op}`],
              [`_users_${key}`]: row[`users${op}`],
              [`_groups_${key}`]: row[`groups${op}`],
            },
            principal,
          );
        })
        .map(({ objectId }) => objectId);

    expect(await find(aclReadFilterSql(principal))).toEqual(
      allowed(canRead, "Read"),
    );
    expect(await find(aclWriteFilterSql(principal, "update"))).toEqual(
      allowed(canUpdate, "Update"),
    );
    expect(await find(aclWriteFilterSql(principal, "delete"))).toEqual(
      allowed(canDelete, "Delete"),
    );
  });
});

describe("不正な ACL カラム", () => {
  // 実テーブルは NOT NULL のため、同名の CTE で NULL の行も用意する
  const matches = async (
    column: "users_read" | "groups_read",
    value: string | null,
    publicRead: number | null = null,
    principal = user("u1", "u1"),
  ) => {
    const list = (name: string) =>
      name === column ? sql`${value}` : sql`NULL`;
    const rows = await db.all(
      sql`WITH cache_rows AS (SELECT ${publicRead} AS public_read, ${list("users_read")} AS users_read, ${list("groups_read")} AS groups_read) SELECT 1 FROM cache_rows WHERE ${aclReadFilterSql(principal)}`,
    );
    return rows.length > 0;
  };

  it.each(["users_read", "groups_read"] as const)(
    "%s が配列でなければ権限なしとし、エラーにしない",
    async (column) => {
      expect(await matches(column, '["u1"]')).toBe(true);
      for (const value of [null, "", "[", "u1", '"u1"', '{"a":"u1"}', "[]"]) {
        expect(await matches(column, value)).toBe(false);
      }
    },
  );

  it.each(["users_read", "groups_read"] as const)(
    "%s の文字列でない要素は、JSON 表記が同じでも一致しない",
    async (column) => {
      const principal = user("[]", "[]");
      expect(await matches(column, '["[]"]', null, principal)).toBe(true);
      expect(await matches(column, "[[]]", null, principal)).toBe(false);
    },
  );

  it("他の主体の許可は有効なまま", async () => {
    expect(await matches("users_read", "[", 1)).toBe(true);
  });
});

describe("他の条件との組み合わせ", () => {
  const where = compileWhere({
    $or: [{ rank: { $lte: 2 } }, { objectId: "admins" }, { objectId: "none" }],
  }).sql;

  it("シート名と where の両方と AND で結合する", async () => {
    const acl = aclReadFilterSql(user("u1", "Admins"));
    expect(await find(and(eq(cacheRows.sheetName, SHEET), acl, where))).toEqual(
      ["public", "user1", "admins"],
    );
    expect(await find(and(where, acl))).toEqual(["public", "user1", "admins"]);
  });

  it("マスターキーでも where とシートの絞り込みは残る", async () => {
    expect(await find(and(aclReadFilterSql(master), where))).toEqual([
      "none",
      "public",
      "user1",
      "admins",
    ]);
  });

  it("limit と offset は ACL で絞った後の行に適用する", async () => {
    expect(
      await find(aclReadFilterSql(user("u1")), { limit: 2, offset: 1 }),
    ).toEqual(["user1", "users"]);
  });
});
