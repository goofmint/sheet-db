import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db/index.ts";
import { sessions } from "../db/schema.ts";
import {
  createSession,
  getSession,
  purgeExpiredSessions,
  revokeSession,
  revokeUserSessions,
  SessionStoreError,
  sessionTokenSchema,
} from "./index.ts";

const db = createDb(env.DB);
const NOW = 1_800_000_000;
const at = (seconds: number) => () => new Date(seconds * 1000);

const issue = (userObjectId = "user000001", ttlSeconds = 60) =>
  createSession(db, { userObjectId, ttlSeconds, now: at(NOW) });

beforeEach(async () => {
  await db.delete(sessions);
});

describe("createSession", () => {
  it("トークンを発行し、期限とともに D1 に保存する", async () => {
    const { token, expiresAt } = await issue();

    expect(sessionTokenSchema.safeParse(token).success).toBe(true);
    expect(expiresAt).toBe(NOW + 60);
    expect(await db.select().from(sessions)).toEqual([
      { token, userObjectId: "user000001", createdAt: NOW, expiresAt },
    ]);
  });

  it("32 バイトの乱数をパディングなしの base64url で表す", async () => {
    const { token } = await createSession(db, {
      userObjectId: "user000001",
      ttlSeconds: 60,
      random: (length) => new Uint8Array(length).fill(0xff),
    });

    expect(token).toBe(`r:${"_".repeat(42)}8`);
  });

  it("発行のたびに異なるトークンになる", async () => {
    expect((await issue()).token).not.toBe((await issue()).token);
  });

  it.each([-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER])(
    "有効期間 %s は拒否する",
    async (ttlSeconds) => {
      await expect(issue("user000001", ttlSeconds)).rejects.toThrow(RangeError);
      expect(await db.$count(sessions)).toBe(0);
    },
  );

  it("乱数源が返す長さが違えば拒否する", async () => {
    await expect(
      createSession(db, {
        userObjectId: "user000001",
        ttlSeconds: 60,
        random: () => new Uint8Array(31),
      }),
    ).rejects.toThrow(RangeError);
  });

  it("トークンが重複したら既存の行を残し、トークンを含まない例外にする", async () => {
    const random = (length: number) => new Uint8Array(length);
    const { token } = await createSession(db, {
      userObjectId: "user000001",
      ttlSeconds: 60,
      random,
    });

    const error: unknown = await createSession(db, {
      userObjectId: "user000002",
      ttlSeconds: 60,
      random,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SessionStoreError);
    expect((error as Error).message).not.toContain(token);
    expect((error as Error).cause).toBeUndefined();
    expect(await getSession(db, token)).toMatchObject({
      userObjectId: "user000001",
    });
  });
});

describe("getSession", () => {
  it("期限の直前まで有効で、期限は延長しない", async () => {
    const { token, expiresAt } = await issue();

    expect(await getSession(db, token, at(expiresAt - 1))).toEqual({
      userObjectId: "user000001",
      createdAt: NOW,
      expiresAt,
    });
  });

  it("期限ちょうどで無効になり、その行だけを削除する", async () => {
    const { token, expiresAt } = await issue();
    const other = await issue();

    expect(await getSession(db, token, at(expiresAt))).toBeUndefined();
    expect(await db.select({ token: sessions.token }).from(sessions)).toEqual([
      { token: other.token },
    ]);
  });

  it("有効期間 0 のセッションは発行時点で期限切れになる", async () => {
    const { token } = await issue("user000001", 0);

    expect(await getSession(db, token, at(NOW))).toBeUndefined();
  });

  it("存在しないトークンや不正な形式は undefined", async () => {
    await issue();

    expect(await getSession(db, `r:${"A".repeat(43)}`)).toBeUndefined();
    expect(await getSession(db, "invalid")).toBeUndefined();
  });
});

describe("失効", () => {
  it("revokeSession は指定したセッションだけを失効させ、繰り返しても失敗しない", async () => {
    const target = await issue();
    const other = await issue();

    await revokeSession(db, target.token);
    await revokeSession(db, target.token);

    expect(await getSession(db, target.token, at(NOW))).toBeUndefined();
    expect(await getSession(db, other.token, at(NOW))).toBeDefined();
  });

  it("revokeUserSessions は対象ユーザーの全セッションだけを失効させる", async () => {
    const mine = [await issue(), await issue()];
    const other = await issue("user000002");

    await revokeUserSessions(db, "user000001");

    for (const { token } of mine) {
      expect(await getSession(db, token, at(NOW))).toBeUndefined();
    }
    expect(await getSession(db, other.token, at(NOW))).toBeDefined();
  });

  it("revokeUserSessions は指定したトークンのセッションを残せる", async () => {
    const current = await issue();
    const old = await issue();
    const other = await issue("user000002");

    await revokeUserSessions(db, "user000001", current.token);

    expect(await getSession(db, current.token, at(NOW))).toBeDefined();
    expect(await getSession(db, old.token, at(NOW))).toBeUndefined();
    expect(await getSession(db, other.token, at(NOW))).toBeDefined();
  });

  it("purgeExpiredSessions は期限切れだけを削除して件数を返す", async () => {
    await issue("user000001", 10);
    await issue("user000001", 20);
    const alive = await issue("user000001", 21);

    expect(await purgeExpiredSessions(db, at(NOW + 20))).toBe(2);
    expect(await db.select({ token: sessions.token }).from(sessions)).toEqual([
      { token: alive.token },
    ]);
    expect(await purgeExpiredSessions(db, at(NOW + 20))).toBe(0);
  });
});

describe("sessionTokenSchema", () => {
  const body = "A".repeat(43);

  it.each([`r:${body}`, `r:-_${"9".repeat(41)}`])(
    "%s を受け付ける",
    (token) => {
      expect(sessionTokenSchema.safeParse(token).success).toBe(true);
    },
  );

  it.each([
    "",
    body,
    `r:${body}A`,
    `r:${body.slice(1)}`,
    `R:${body}`,
    `r:${body.slice(1)}=`,
    `r:${body.slice(1)}+`,
    `r:${body}\n`,
  ])("%j を拒否する", (token) => {
    expect(sessionTokenSchema.safeParse(token).success).toBe(false);
  });
});
