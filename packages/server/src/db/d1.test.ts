import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "./index.ts";
import { cacheRows, emailTokens } from "./schema.ts";

const db = createDb(env.DB);

const row = {
  sheetName: "Todo",
  objectId: "obj1",
  rowNumber: 3,
  data: { title: "牛乳を買う" },
  createdAt: "2026-12-28T00:00:00.000Z",
  updatedAt: "2026-12-28T00:00:00.000Z",
};

// 同じファイル内のテストは D1 の状態を共有するため、毎回空にする
beforeEach(async () => {
  await db.delete(cacheRows);
  await db.delete(emailTokens);
});

describe("マイグレーション適用後の D1", () => {
  it.each(["reset", "verify"])(
    "email_tokens.kind に %s を保存できる",
    async (kind) => {
      await env.DB.prepare(
        "INSERT INTO email_tokens (token, user_object_id, kind, expires_at) VALUES (?, ?, ?, ?)",
      )
        .bind("t1", "u1", kind, 1000)
        .run();

      expect(await db.select().from(emailTokens)).toEqual([
        { token: "t1", userObjectId: "u1", kind, email: null, expiresAt: 1000 },
      ]);
    },
  );

  it("email_tokens.kind の CHECK 制約が不正な値を拒否する", async () => {
    await expect(
      env.DB.prepare(
        "INSERT INTO email_tokens (token, user_object_id, kind, expires_at) VALUES (?, ?, ?, ?)",
      )
        .bind("t1", "u1", "invalid", 1000)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);
  });

  it("ACL を省略した行には DB の既定値 0 / [] が入る", async () => {
    await env.DB.prepare(
      `INSERT INTO cache_rows (sheet_name, object_id, row_number, data, created_at, updated_at)
       VALUES ('Todo', 'obj1', 3, '{}', '', '')`,
    ).run();

    expect(
      await env.DB.prepare(
        `SELECT public_read, public_update, public_delete,
                users_read, users_update, users_delete,
                groups_read, groups_update, groups_delete
         FROM cache_rows`,
      ).first(),
    ).toEqual({
      public_read: 0,
      public_update: 0,
      public_delete: 0,
      users_read: "[]",
      users_update: "[]",
      users_delete: "[]",
      groups_read: "[]",
      groups_update: "[]",
      groups_delete: "[]",
    });
  });

  it("cache_rows は同じシートの objectId 重複だけを拒否する", async () => {
    await db.insert(cacheRows).values(row);
    await db.insert(cacheRows).values({ ...row, sheetName: "Memo" });

    await expect(
      env.DB.prepare(
        `INSERT INTO cache_rows (sheet_name, object_id, row_number, data, created_at, updated_at)
         VALUES ('Todo', 'obj1', 4, '{}', '', '')`,
      ).run(),
    ).rejects.toThrow(/UNIQUE constraint failed/);
    expect(await db.$count(cacheRows)).toBe(2);
  });
});
