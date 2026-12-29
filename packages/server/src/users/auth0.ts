import { PARSE_ERROR_CODES } from "@sheetdb/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { fromCacheRow, fromSheetRow } from "../acl/index.ts";
import {
  createSession,
  invalidAuth0Token,
  revokeSession,
  verifyAuth0IdToken,
} from "../auth/index.ts";
import {
  type CacheContext,
  ensureSheetCache,
  ingestSheet,
  queryCacheRows,
} from "../cache/index.ts";
import { getConfig } from "../config/index.ts";
import { cacheRows } from "../db/schema.ts";
import { emailAddressSchema } from "../email/mime.ts";
import type { Bindings } from "../env.ts";
import {
  objectNotFound,
  ParseError,
  unsupportedService,
} from "../errors/index.ts";
import { USERS_SHEET, type UserValues, userWithSessionToken } from "./index.ts";
import { signUp, type SignUpInput, type SignUpResult } from "./signup.ts";

const credentialsSchema = z.object({
  id: z.string().min(1),
  id_token: z.string().min(1),
});
/** シートに保存した `authData`。 */
const storedAuthDataSchema = z.object({ auth0: z.object({ id: z.string() }) });

export type Auth0SignInResult =
  | { created: false; user: Record<string, unknown> }
  | { created: true; user: SignUpResult & { username: string } };

/**
 * Auth0 の `sub` が一致するユーザーをキャッシュから探す。無ければ undefined。
 * シート上で重複していれば、行番号の小さいほうを返す。ACL は評価しない。
 */
export async function findUserByAuth0Id(
  ctx: CacheContext,
  sub: string,
): Promise<UserValues | undefined> {
  if (!(await ensureSheetCache(ctx, USERS_SHEET))) return undefined;
  const [row] = await queryCacheRows(ctx.db, USERS_SHEET, {
    where: sql`json_extract(${cacheRows.data}, '$.authData.auth0.id') = ${sub}`,
    limit: 1,
  });
  return row && { ...fromCacheRow(row), objectId: row.objectId };
}

/** キャッシュを更新しながら、シートの最新の内容から探す。 */
async function findUserInSheet(
  ctx: CacheContext,
  sub: string,
): Promise<UserValues | undefined> {
  const { rows } = await ingestSheet(
    await ctx.getSheetsClient(),
    ctx.db,
    USERS_SHEET,
    { ttlSeconds: await getConfig(ctx.db, ctx.env, "cache_ttl_seconds") },
  );
  const row = rows.find(
    ({ values }) =>
      storedAuthDataSchema.safeParse(values.authData).data?.auth0.id === sub,
  );
  return row && { ...fromSheetRow(row), objectId: row.objectId };
}

/** 既存のユーザーとの重複で作成できなかったか。 */
const isDuplicate = (error: unknown) =>
  error instanceof ParseError &&
  (error.code === PARSE_ERROR_CODES.UsernameTaken ||
    error.code === PARSE_ERROR_CODES.EmailTaken ||
    error.message === "authData must be unique.");

/**
 * `authData.auth0` を検証し、`sub` が一致するユーザーでログインする。
 * 無ければ作成する（設計 §6.2）。どちらの場合もセッションを発行する。
 * `bodyAcl`、`objectId`、`fields` は作成時にだけ使う。
 */
export async function signInWithAuth0(
  ctx: CacheContext,
  env: Bindings,
  authData: Readonly<Record<string, unknown>>,
  {
    bodyAcl,
    objectId,
    fields,
  }: Pick<SignUpInput, "bodyAcl" | "objectId" | "fields">,
): Promise<Auth0SignInResult> {
  const { db } = ctx;
  const [domain, clientId, ttlSeconds] = await Promise.all([
    getConfig(db, env, "auth0_domain"),
    getConfig(db, env, "auth0_client_id"),
    getConfig(db, env, "session_ttl_seconds"),
  ]);
  // 検証できないプロバイダーが混ざっていれば、無視せずに拒否する
  const supported = Object.keys(authData).every((name) => name === "auth0");
  if (!supported || domain === undefined || clientId === undefined) {
    throw unsupportedService();
  }

  const credentials = credentialsSchema.safeParse(authData.auth0);
  if (!credentials.success) throw invalidAuth0Token();
  const identity = await verifyAuth0IdToken(credentials.data.id_token, {
    domain,
    clientId,
  });
  const { sub } = identity;
  if (sub !== credentials.data.id) throw invalidAuth0Token();

  // キャッシュに未反映のユーザーもいるため、無ければシートも調べる
  const findUser = async () =>
    (await findUserByAuth0Id(ctx, sub)) ?? (await findUserInSheet(ctx, sub));
  const logIn = async (user: UserValues): Promise<Auth0SignInResult> => {
    const { token } = await createSession(db, {
      userObjectId: user.objectId,
      ttlSeconds,
    });
    // 途中でユーザーが削除されていれば、その失効処理から漏れている
    const latest = await findUser();
    if (latest?.objectId !== user.objectId) {
      await revokeSession(db, token);
      throw objectNotFound();
    }
    return { created: false, user: userWithSessionToken(user, token) };
  };
  const existing = await findUserByAuth0Id(ctx, sub);
  if (existing) return logIn(existing);

  // 確認されていないアドレスは、本人のものとは限らないので使わない
  const email = identity.emailVerified
    ? emailAddressSchema.safeParse(identity.email).data
    : undefined;
  try {
    const created = await signUp(ctx, env, {
      username: sub,
      email,
      bodyAcl,
      objectId,
      fields: {
        ...fields,
        // マスターキー付きの入力ではなく、トークンだけで決める。null は空欄になる
        emailVerified: email === undefined ? null : true,
        // ID トークンは保存しない
        authData: { auth0: { id: sub } },
      },
    });
    return { created: true, user: { ...created, username: sub } };
  } catch (error) {
    if (!isDuplicate(error)) throw error;
    // 同時のリクエストが先に作成したか、キャッシュが古ければ、そのユーザーでログインする
    const user = await findUser();
    if (!user) throw error;
    return logIn(user);
  }
}
