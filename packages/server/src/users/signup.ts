import { PARSE_ERROR_CODES } from "@sheetdb/shared";
import { mergeAclColumns, resolveCreateAcl } from "../acl/index.ts";
import { createSession, hashPassword } from "../auth/index.ts";
import type { CacheContext } from "../cache/index.ts";
import { getConfig } from "../config/index.ts";
import { getSheetWriter } from "../do/index.ts";
import { sendVerificationEmail } from "../email/templates.ts";
import type { Bindings } from "../env.ts";
import { emailTaken, ParseError, usernameTaken } from "../errors/index.ts";
import { logError } from "../log/index.ts";
import { generateObjectId } from "../parse/index.ts";
import { findUser, USERS_SHEET } from "./index.ts";

export interface SignUpInput {
  username: string;
  /** 平文のパスワード。保存するのはハッシュだけ。`authData` で作成するユーザーには無い。 */
  password?: string | undefined;
  /** 形式を検証済みのメールアドレス。 */
  email?: string | undefined;
  /** リクエストの `ACL`。無ければ undefined。 */
  bodyAcl: unknown;
  /** 使用する objectId。省略時は生成する。形式を検証済みであること。 */
  objectId?: string | undefined;
  /** その他のフィールド。クライアントが送った `_` 始まりのキーと、真偽値でも `null` でもない `emailVerified` は事前に拒否すること。 */
  fields: Readonly<Record<string, unknown>>;
}

export interface SignUpResult {
  objectId: string;
  createdAt: unknown;
  /** メールの確認が必要なユーザーには発行しない。 */
  sessionToken?: string;
}

/** 使用済みの `username` は 202、`email` は 203。 */
async function assertAvailable(
  ctx: CacheContext,
  { username, email }: Pick<SignUpInput, "username" | "email">,
): Promise<void> {
  if (await findUser(ctx, { username })) throw usernameTaken();
  if (email !== undefined && (await findUser(ctx, { email }))) {
    throw emailTaken();
  }
}

/**
 * 書き込み時の一意制約の違反（142）を、`username` なら 202、`email` なら 203 にする。
 * キャッシュの検索では見つからない重複（同時のサインアップやシートの直接編集）も判別できる。
 */
export function toTakenError(error: unknown): unknown {
  if (
    error instanceof ParseError &&
    error.code === PARSE_ERROR_CODES.ValidationError
  ) {
    if (error.message === "username must be unique.") return usernameTaken();
    if (error.message === "email must be unique.") return emailTaken();
  }
  return error;
}

/**
 * ユーザーを作成する（設計 §6.1）。メールの確認が必要なら確認メールを送り、
 * 不要ならセッションを発行する。
 */
export async function signUp(
  ctx: CacheContext,
  env: Bindings,
  {
    username,
    password,
    email,
    bodyAcl,
    objectId = generateObjectId(),
    fields,
  }: SignUpInput,
): Promise<SignUpResult> {
  const { db } = ctx;
  const acl = resolveCreateAcl({
    bodyAcl,
    sheetName: USERS_SHEET,
    ownerObjectId: objectId,
    // `_Users` では使わない
    defaultAcl: {},
  });
  // 設定の誤りで行だけが残らないよう、書き込みの前に読む
  const [allowAddColumn, ttlSeconds, verifyEmails, writer] = await Promise.all([
    getConfig(db, env, "allow_add_column_via_api"),
    getConfig(db, env, "session_ttl_seconds"),
    getConfig(db, env, "verify_user_emails"),
    getSheetWriter(env),
  ]);
  await assertAvailable(ctx, { username, email });

  const needsVerification =
    verifyEmails && email !== undefined && fields.emailVerified !== true;
  const values = {
    ...fields,
    // 確認メールを送らないユーザーは空欄にし、ログインを妨げない
    ...(needsVerification && { emailVerified: false }),
    username,
    ...(email !== undefined && { email }),
    ...(password !== undefined && {
      _password_hash: await hashPassword(password),
    }),
  };
  const write = await writer
    .createRow(USERS_SHEET, mergeAclColumns(values, acl), {
      allowAddColumn,
      objectId,
    })
    .catch((error: unknown) => {
      throw toTakenError(error);
    });

  const created = { objectId, createdAt: write.values.createdAt };
  if (needsVerification) {
    // 行は作成済みなので、送信に失敗してもサインアップは成功とする
    ctx.waitUntil(
      sendVerificationEmail(db, env, { userObjectId: objectId, email }).catch(
        (error: unknown) => {
          logError("email_send_failed", error);
        },
      ),
    );
  }
  // ログインを 205 で拒否する相手に、セッションを渡さない。
  // `email` が無くても、マスターキーで FALSE を指定すれば対象になる
  if (verifyEmails && write.values.emailVerified === false) return created;

  const { token } = await createSession(db, {
    userObjectId: objectId,
    ttlSeconds,
  });
  return { ...created, sessionToken: token };
}
