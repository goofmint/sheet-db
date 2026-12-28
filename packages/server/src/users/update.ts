import { PARSE_ERROR_CODES } from "@sheetdb/shared";
import { hashPassword, revokeUserSessions } from "../auth/index.ts";
import type { CacheContext } from "../cache/index.ts";
import { getConfig } from "../config/index.ts";
import { getSheetWriter } from "../do/index.ts";
import { sendVerificationEmail } from "../email/templates.ts";
// index.ts は送信用の cloudflare:email も読み込むため、必要なモジュールだけを読み込む
import { revokeUserEmailTokens } from "../email/tokens.ts";
import type { Bindings } from "../env.ts";
import {
  emailTaken,
  logInternalError,
  ParseError,
  usernameTaken,
} from "../errors/index.ts";
import { getUser, USERS_SHEET, type UserValues } from "./index.ts";

export interface UserChanges {
  /** 空でないこと。 */
  username?: string | undefined;
  /** 平文のパスワード。保存するのはハッシュだけ。 */
  password?: string | undefined;
  /** 形式を検証済みのメールアドレス。null なら削除する。 */
  email?: string | null | undefined;
  /**
   * その他のフィールドと ACL カラム。原子操作も指定できる。
   * クライアントが送った `_` 始まりのキーは事前に拒否すること。
   */
  fields: Readonly<Record<string, unknown>>;
}

export interface UpdateUserOptions {
  /** パスワードを変更しても失効させないセッション。 */
  keepSessionToken?: string | undefined;
}

/** 書き込み時の一意制約の違反（142）を、`username` なら 202、`email` なら 203 にする。 */
// TODO(T3-10): サインアップ（T6-3）の同じ変換と共通化する
function toTakenError(error: unknown): unknown {
  if (
    error instanceof ParseError &&
    error.code === PARSE_ERROR_CODES.ValidationError
  ) {
    if (error.message === "username must be unique.") return usernameTaken();
    if (error.message === "email must be unique.") return emailTaken();
  }
  return error;
}

/** 変更後のアドレスに確認メールを送る。 */
async function sendVerification(
  ctx: CacheContext,
  env: Bindings,
  userObjectId: string,
  email: string,
): Promise<void> {
  try {
    await sendVerificationEmail(ctx.db, env, { userObjectId, email });
  } finally {
    // 送信の間にアドレスがまた変わっていれば、今のトークンで新しいアドレスを
    // 確認済みにできてしまう。トークンは宛先を持たないため、まとめて失効させる
    const latest = await getUser(ctx, userObjectId);
    if (latest?.email !== email) {
      await revokeUserEmailTokens(ctx.db, userObjectId, "verify");
    }
  }
}

/**
 * ユーザーを更新し、書き込み後の行を返す（設計 §6.1、§6.3）。ACL は評価しない。
 *
 * パスワードを変えると、`keepSessionToken` 以外のセッションを失効させる。
 * メールアドレスを変えると確認状況を初期化し、`verify_user_emails` が true なら確認メールを送る。
 * `current` は変更前の行で、メールアドレスが変わるかの判定に使う。
 */
export async function updateUser(
  ctx: CacheContext,
  env: Bindings,
  current: Readonly<UserValues>,
  { username, password, email, fields }: UserChanges,
  { keepSessionToken }: UpdateUserOptions = {},
): Promise<Record<string, unknown>> {
  const { db } = ctx;
  const { objectId } = current;
  // 設定の誤りで行だけが変わらないよう、書き込みの前に読む
  const [allowAddColumn, verifyEmails, writer] = await Promise.all([
    getConfig(db, env, "allow_add_column_via_api"),
    getConfig(db, env, "verify_user_emails"),
    getSheetWriter(env),
  ]);

  const emailChanged = email !== undefined && email !== (current.email ?? null);
  const needsVerification =
    emailChanged &&
    email !== null &&
    verifyEmails &&
    fields.emailVerified !== true;

  // 変更前のアドレスに届いたリンクで、新しいアドレスを確認済みにしたり、パスワードを
  // 変えたりできないようにする。書き込みの後では、失敗したときに再送しても失効しない
  if (emailChanged) await revokeUserEmailTokens(db, objectId);

  const { values } = await writer
    .updateRow(
      USERS_SHEET,
      objectId,
      {
        // 変更前のアドレスの確認結果を引き継がない。確認メールを送らないなら空欄にする
        ...(emailChanged && {
          emailVerified: needsVerification ? false : { __op: "Delete" },
        }),
        ...fields,
        ...(username !== undefined && { username }),
        ...(email !== undefined && { email }),
        ...(password !== undefined && {
          _password_hash: await hashPassword(password),
        }),
      },
      { allowAddColumn },
    )
    .catch((error: unknown) => {
      throw toTakenError(error);
    });

  if (needsVerification) {
    // 行は更新済みなので、送信に失敗しても更新は成功とする
    ctx.waitUntil(
      sendVerification(ctx, env, objectId, email).catch(logInternalError),
    );
  }
  // 変更の途中に古いパスワードで作られたセッションも消すため、書き込みの後に失効させる
  if (password !== undefined) {
    await revokeUserSessions(db, objectId, keepSessionToken);
    await revokeUserEmailTokens(db, objectId, "reset");
  }
  return values;
}
