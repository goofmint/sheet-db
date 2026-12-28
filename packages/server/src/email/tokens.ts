import { and, eq, gt, lte } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/index.ts";
import { emailTokens, type EmailTokenKind } from "../db/schema.ts";
import { toBase64Url } from "../encoding/base64.ts";
import {
  cryptoRandomBytes,
  type Clock,
  type RandomBytes,
} from "../parse/index.ts";
import { EmailTokenStoreError } from "./errors.ts";

const TOKEN_BYTES = 32;

/** メールトークンの有効期間の既定値（1 時間、設計 §6.3）。 */
export const EMAIL_TOKEN_TTL_SECONDS = 3600;

/** メールトークンの形式（32 バイトの base64url）を検証するスキーマ。 */
export const emailTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** `verify` では、確認の対象になる宛先を必ず渡す。`reset` では保存しない。 */
export type CreateEmailTokenOptions = CreateEmailTokenBase &
  ({ kind: "reset"; email?: string } | { kind: "verify"; email: string });

interface CreateEmailTokenBase {
  userObjectId: string;
  /** true なら、同じユーザーと種別の古いトークンを同時に失効させる。 */
  replaceExisting?: boolean;
  /** 有効期間（秒）。既定は 1 時間。 */
  ttlSeconds?: number;
  /** 現在時刻。テスト用。 */
  now?: Clock;
  /** トークンの乱数源。テスト用。 */
  random?: RandomBytes;
}

/** 有効なトークンが指すユーザー。 */
export interface EmailTokenOwner {
  userObjectId: string;
}

const systemClock: Clock = () => new Date();

const unixSeconds = (now: Clock) => Math.floor(now().getTime() / 1000);

/** 消費したトークンの情報。 */
export interface ConsumedEmailToken extends EmailTokenOwner {
  /** `verify` のリンクを送った宛先。記録が無ければ省く。 */
  email?: string;
}

/** D1 の失敗を、トークンを含まない例外に置き換える。 */
async function guard<T>(operation: PromiseLike<T>): Promise<T> {
  try {
    return await operation;
  } catch {
    throw new EmailTokenStoreError();
  }
}

const deleteUserTokens = (
  db: Db,
  userObjectId: string,
  kind?: EmailTokenKind,
) =>
  db
    .delete(emailTokens)
    .where(
      and(
        eq(emailTokens.userObjectId, userObjectId),
        kind && eq(emailTokens.kind, kind),
      ),
    );

/**
 * トークンを発行して D1 に保存する。
 * 返り値は本人宛てのメールのリンク以外に出さないこと。
 */
export async function createEmailToken(
  db: Db,
  {
    userObjectId,
    kind,
    email,
    replaceExisting = false,
    ttlSeconds = EMAIL_TOKEN_TTL_SECONDS,
    now = systemClock,
    random = cryptoRandomBytes,
  }: CreateEmailTokenOptions,
): Promise<string> {
  const expiresAt = unixSeconds(now) + ttlSeconds;
  if (
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds <= 0 ||
    !Number.isSafeInteger(expiresAt)
  ) {
    throw new RangeError("メールトークンの有効期間が許容範囲外です");
  }
  const bytes = random(TOKEN_BYTES);
  if (bytes.length !== TOKEN_BYTES) {
    throw new RangeError("乱数源が要求した長さのバイト列を返しませんでした");
  }
  const token = toBase64Url(bytes);
  const insert = db.insert(emailTokens).values({
    token,
    userObjectId,
    kind,
    email: kind === "verify" ? email : null,
    expiresAt,
  });
  // 同時に発行しても 1 件だけが残るよう、失効と発行を不可分に行う
  await guard<unknown>(
    replaceExisting
      ? db.batch([deleteUserTokens(db, userObjectId, kind), insert])
      : insert,
  );
  return token;
}

/**
 * トークンを消費せずに検証する。リセットフォームの表示など、
 * 後で `consumeEmailToken` を呼ぶ前の確認に使う。
 */
export async function getEmailToken(
  db: Db,
  token: string,
  kind: EmailTokenKind,
  now: Clock = systemClock,
): Promise<EmailTokenOwner | undefined> {
  if (!emailTokenSchema.safeParse(token).success) return undefined;
  const [owner] = await guard(
    db
      .select({ userObjectId: emailTokens.userObjectId })
      .from(emailTokens)
      .where(
        and(
          eq(emailTokens.token, token),
          eq(emailTokens.kind, kind),
          gt(emailTokens.expiresAt, unixSeconds(now)),
        ),
      ),
  );
  return owner;
}

/**
 * トークンを消費し、対応するユーザーを返す。1 文の DELETE で削除と取得を行うため、
 * 同時に呼ばれても成功するのは 1 回だけ。
 * 形式が不正、存在しない、期限切れ、種別違いのいずれかなら undefined
 * （期限切れの行は削除し、種別違いの行は残す）。
 */
export async function consumeEmailToken(
  db: Db,
  token: string,
  kind: EmailTokenKind,
  now: Clock = systemClock,
): Promise<ConsumedEmailToken | undefined> {
  if (!emailTokenSchema.safeParse(token).success) return undefined;
  const [row] = await guard(
    db
      .delete(emailTokens)
      .where(and(eq(emailTokens.token, token), eq(emailTokens.kind, kind)))
      .returning({
        userObjectId: emailTokens.userObjectId,
        email: emailTokens.email,
        expiresAt: emailTokens.expiresAt,
      }),
  );
  if (!row || row.expiresAt <= unixSeconds(now)) return undefined;
  return {
    userObjectId: row.userObjectId,
    ...(row.email !== null && { email: row.email }),
  };
}

/** ユーザーのトークンを失効させる。`kind` を省略すると全種別が対象。 */
export async function revokeUserEmailTokens(
  db: Db,
  userObjectId: string,
  kind?: EmailTokenKind,
): Promise<void> {
  await guard(deleteUserTokens(db, userObjectId, kind));
}

/** 期限切れのトークンをすべて削除し、削除した件数を返す。 */
export async function purgeExpiredEmailTokens(
  db: Db,
  now: Clock = systemClock,
): Promise<number> {
  const { meta } = await guard(
    db.delete(emailTokens).where(lte(emailTokens.expiresAt, unixSeconds(now))),
  );
  return meta.changes;
}
