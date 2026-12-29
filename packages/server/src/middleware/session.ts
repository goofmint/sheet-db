import type { Context } from "hono";
import { getSession, type Session } from "../auth/index.ts";
import { createDb } from "../db/index.ts";
import { invalidSessionToken, sessionMissing } from "../errors/index.ts";
import type { ParseEnv } from "./parse.ts";

/**
 * 有効なセッションがあれば `c.var.session` に設定して返す。
 *
 * トークンが無い、無効、期限切れのいずれでも例外にせず undefined を返す。
 * マスターキーのリクエストではトークンを検証せず、常に undefined を返す。
 * 有効なセッションは、同じリクエストの 2 回目以降は D1 を読まずに返す。
 */
export async function findSession(
  c: Context<ParseEnv>,
): Promise<Session | undefined> {
  const { isMaster, sessionToken } = c.var.parse;
  if (isMaster || !sessionToken) return undefined;
  if (c.var.session) return c.var.session;

  const session = await getSession(createDb(c.env.DB), sessionToken);
  if (session) c.set("session", session);
  return session;
}

/**
 * セッショントークンの OpenAPI セキュリティスキーム名。セッション必須のルートは
 * `createRoute()` に `security: [{ [SESSION_TOKEN_SECURITY]: [] }]` を指定する。
 */
export const SESSION_TOKEN_SECURITY = "sessionToken";

/**
 * リクエストのセッションを検証し、`c.var.session` に設定して返す。
 *
 * トークンが無ければ undefined（匿名）、無効または期限切れなら 209。
 * マスターキーのリクエストではトークンを検証せず、常に undefined を返す。
 * 同じリクエストで 2 回目以降は、設定済みの結果を返す。
 */
export async function resolveSession(
  c: Context<ParseEnv>,
): Promise<Session | undefined> {
  const { isMaster, sessionToken } = c.var.parse;
  const session = await findSession(c);
  if (!session && sessionToken && !isMaster) throw invalidSessionToken();
  return session;
}

/**
 * セッションを必須とする。トークンが無ければ 206、無効または期限切れなら 209。
 * マスターキーのリクエストではセッションを要求せず、undefined を返す。
 */
export async function requireSession(
  c: Context<ParseEnv>,
): Promise<Session | undefined> {
  const session = await resolveSession(c);
  if (!session && !c.var.parse.isMaster) throw sessionMissing();
  return session;
}
