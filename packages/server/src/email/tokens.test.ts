import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db/index.ts";
import { emailTokens, type EmailTokenKind } from "../db/schema.ts";
import {
  consumeEmailToken,
  createEmailToken,
  EmailTokenStoreError,
  emailTokenSchema,
  getEmailToken,
  purgeExpiredEmailTokens,
  revokeUserEmailTokens,
} from "./index.ts";

const db = createDb(env.DB);
const NOW = 1_800_000_000;
const at = (seconds: number) => () => new Date(seconds * 1000);

const issue = (
  kind: EmailTokenKind = "reset",
  userObjectId = "user000001",
  ttlSeconds?: number,
) =>
  createEmailToken(db, {
    userObjectId,
    kind,
    email: "user@example.com",
    now: at(NOW),
    ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
  });

const remaining = async () =>
  (await db.select({ token: emailTokens.token }).from(emailTokens)).map(
    (row) => row.token,
  );

beforeEach(async () => {
  await db.delete(emailTokens);
});

describe("createEmailToken", () => {
  it("32 バイトの base64url トークンを発行し、1 時間の期限で保存する", async () => {
    const token = await issue("verify");

    expect(emailTokenSchema.safeParse(token).success).toBe(true);
    expect(await db.select().from(emailTokens)).toEqual([
      {
        token,
        userObjectId: "user000001",
        kind: "verify",
        email: "user@example.com",
        expiresAt: NOW + 3600,
      },
    ]);
  });

  it("発行のたびに異なるトークンになる", async () => {
    expect(await issue()).not.toBe(await issue());
  });

  it.each([0, -1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER])(
    "有効期間 %s は拒否する",
    async (ttlSeconds) => {
      await expect(issue("reset", "user000001", ttlSeconds)).rejects.toThrow(
        RangeError,
      );
      expect(await remaining()).toEqual([]);
    },
  );

  it("reset でも宛先を保存する", async () => {
    await issue("reset");

    expect(await db.select().from(emailTokens)).toMatchObject([
      { email: "user@example.com" },
    ]);
  });

  it("乱数源が返す長さが違えば拒否する", async () => {
    await expect(
      createEmailToken(db, {
        userObjectId: "user000001",
        kind: "reset",
        random: () => new Uint8Array(31),
      }),
    ).rejects.toThrow(RangeError);
  });

  it("保存に失敗したら、トークンを含まない例外にする", async () => {
    const options = {
      userObjectId: "user000001",
      kind: "reset",
      random: (length: number) => new Uint8Array(length),
    } as const;
    const token = await createEmailToken(db, options);

    const error: unknown = await createEmailToken(db, options).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(EmailTokenStoreError);
    expect((error as Error).message).not.toContain(token);
    expect((error as Error).cause).toBeUndefined();
  });
});

describe("getEmailToken", () => {
  it("消費せずにユーザーを返す", async () => {
    const token = await issue();

    for (let i = 0; i < 2; i++) {
      expect(await getEmailToken(db, token, "reset", at(NOW + 3599))).toEqual({
        userObjectId: "user000001",
      });
    }
  });

  it("期限切れ、種別違い、不正な形式は undefined", async () => {
    const token = await issue();

    expect(
      await getEmailToken(db, token, "reset", at(NOW + 3600)),
    ).toBeUndefined();
    expect(await getEmailToken(db, token, "verify", at(NOW))).toBeUndefined();
    expect(await getEmailToken(db, "invalid", "reset")).toBeUndefined();
  });
});

describe("consumeEmailToken", () => {
  it("期限の直前まで有効で、1 回だけ使える", async () => {
    const token = await issue();
    const other = await issue();

    expect(await consumeEmailToken(db, token, "reset", at(NOW + 3599))).toEqual(
      { userObjectId: "user000001", email: "user@example.com" },
    );
    expect(
      await consumeEmailToken(db, token, "reset", at(NOW)),
    ).toBeUndefined();
    expect(await remaining()).toEqual([other]);
  });

  it("同時に消費しても成功するのは 1 回だけ", async () => {
    const token = await issue();

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        consumeEmailToken(db, token, "reset", at(NOW)),
      ),
    );

    expect(results.filter((owner) => owner !== undefined)).toHaveLength(1);
  });

  it("期限ちょうどで無効になり、行を削除する", async () => {
    const token = await issue();

    expect(
      await consumeEmailToken(db, token, "reset", at(NOW + 3600)),
    ).toBeUndefined();
    expect(await remaining()).toEqual([]);
  });

  it("種別が違えば拒否し、本来の用途では引き続き使える", async () => {
    const token = await issue("verify");

    expect(
      await consumeEmailToken(db, token, "reset", at(NOW)),
    ).toBeUndefined();
    expect(await consumeEmailToken(db, token, "verify", at(NOW))).toEqual({
      userObjectId: "user000001",
      email: "user@example.com",
    });
  });

  it("存在しないトークンや不正な形式は undefined", async () => {
    expect(
      await consumeEmailToken(db, "A".repeat(43), "reset"),
    ).toBeUndefined();
    expect(await consumeEmailToken(db, "invalid", "reset")).toBeUndefined();
  });
});

describe("失効", () => {
  it("revokeUserEmailTokens は対象ユーザーの指定した種別だけを削除する", async () => {
    await issue("reset");
    const verify = await issue("verify");
    const other = await issue("reset", "user000002");

    await revokeUserEmailTokens(db, "user000001", "reset");
    expect((await remaining()).sort()).toEqual([verify, other].sort());

    await revokeUserEmailTokens(db, "user000001");
    expect(await remaining()).toEqual([other]);
  });

  it("purgeExpiredEmailTokens は期限切れだけを削除して件数を返す", async () => {
    await issue("reset", "user000001", 10);
    await issue("verify", "user000001", 20);
    const alive = await issue("reset", "user000001", 21);

    expect(await purgeExpiredEmailTokens(db, at(NOW + 20))).toBe(2);
    expect(await remaining()).toEqual([alive]);
  });
});
