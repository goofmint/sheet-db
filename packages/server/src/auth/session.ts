import { and, eq, lte, ne } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/index.ts";
import { sessions } from "../db/schema.ts";
import { toBase64Url } from "../encoding/base64.ts";
import {
  cryptoRandomBytes,
  type Clock,
  type RandomBytes,
} from "../parse/index.ts";
import { SessionStoreError } from "./errors.ts";

const TOKEN_PREFIX = "r:";
const TOKEN_BYTES = 32;

/** セッショントークンの形式（`r:` + 32 バイトの base64url、設計 §6.1）を検証するスキーマ。 */
export const sessionTokenSchema = z.string().regex(/^r:[A-Za-z0-9_-]{43}$/);

/** 有効なセッション。時刻は Unix 秒。 */
export interface Session {
  userObjectId: string;
  createdAt: number;
  expiresAt: number;
}

export interface CreateSessionOptions {
  userObjectId: string;
  /** 有効期間（秒）。設定 `session_ttl_seconds` の値を渡す。 */
  ttlSeconds: number;
  /** 現在時刻。テスト用。 */
  now?: Clock;
  /** トークンの乱数源。テスト用。 */
  random?: RandomBytes;
}

export interface CreatedSession {
  token: string;
  /** 有効期限（Unix 秒）。 */
  expiresAt: number;
}

const systemClock: Clock = () => new Date();

const unixSeconds = (now: Clock) => Math.floor(now().getTime() / 1000);

/** D1 の失敗を、トークンを含まない例外に置き換える。 */
async function guard<T>(operation: PromiseLike<T>): Promise<T> {
  try {
    return await operation;
  } catch {
    throw new SessionStoreError();
  }
}

/**
 * セッションを発行して D1 に保存する。
 * 返り値のトークンは、ログインやサインアップのレスポンス以外に出さないこと。
 */
export async function createSession(
  db: Db,
  {
    userObjectId,
    ttlSeconds,
    now = systemClock,
    random = cryptoRandomBytes,
  }: CreateSessionOptions,
): Promise<CreatedSession> {
  const createdAt = unixSeconds(now);
  const expiresAt = createdAt + ttlSeconds;
  if (
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds < 0 ||
    !Number.isSafeInteger(expiresAt)
  ) {
    throw new RangeError("セッションの有効期間が許容範囲外です");
  }
  const bytes = random(TOKEN_BYTES);
  if (bytes.length !== TOKEN_BYTES) {
    throw new RangeError("乱数源が要求した長さのバイト列を返しませんでした");
  }
  const token = `${TOKEN_PREFIX}${toBase64Url(bytes)}`;
  await guard(
    db.insert(sessions).values({ token, userObjectId, createdAt, expiresAt }),
  );
  return { token, expiresAt };
}

/**
 * トークンに対応する有効なセッションを返す。
 * 形式が不正、存在しない、期限切れのいずれかなら undefined。期限切れの行はその場で削除する。
 */
export async function getSession(
  db: Db,
  token: string,
  now: Clock = systemClock,
): Promise<Session | undefined> {
  if (!sessionTokenSchema.safeParse(token).success) return undefined;

  const [session] = await guard(
    db
      .select({
        userObjectId: sessions.userObjectId,
        createdAt: sessions.createdAt,
        expiresAt: sessions.expiresAt,
      })
      .from(sessions)
      .where(eq(sessions.token, token)),
  );
  if (!session) return undefined;

  const current = unixSeconds(now);
  if (session.expiresAt <= current) {
    await guard(
      db
        .delete(sessions)
        .where(
          and(eq(sessions.token, token), lte(sessions.expiresAt, current)),
        ),
    );
    return undefined;
  }
  return session;
}

/** セッションを 1 件失効させる。存在しないトークンでもエラーにしない。 */
export async function revokeSession(db: Db, token: string): Promise<void> {
  await guard(db.delete(sessions).where(eq(sessions.token, token)));
}

/**
 * ユーザーの全セッションを失効させる（パスワードリセットなど）。
 * `exceptToken` を渡すと、そのセッションだけを残す（本人によるパスワードの変更など）。
 */
export async function revokeUserSessions(
  db: Db,
  userObjectId: string,
  exceptToken?: string,
): Promise<void> {
  await guard(
    db
      .delete(sessions)
      .where(
        and(
          eq(sessions.userObjectId, userObjectId),
          exceptToken === undefined
            ? undefined
            : ne(sessions.token, exceptToken),
        ),
      ),
  );
}

/** 期限切れのセッションをすべて削除し、削除した件数を返す。 */
export async function purgeExpiredSessions(
  db: Db,
  now: Clock = systemClock,
): Promise<number> {
  const { meta } = await guard(
    db.delete(sessions).where(lte(sessions.expiresAt, unixSeconds(now))),
  );
  return meta.changes;
}
