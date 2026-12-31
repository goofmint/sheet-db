import { CONFIG_DEFAULTS } from "@sheetdb/shared";
import { z } from "zod";
import {
  appNameSchema,
  CACHE_TTL_MESSAGE,
  auth0DomainSchema,
  cacheTtlSecondsSchema,
  emailFromSchema,
  textSchema,
  urlSchema,
} from "../config/schema.ts";
import { CliError } from "../errors.ts";
import type { AnswerId } from "../options.ts";
import { askConfirm, askText, emptyAsUnset } from "../prompts/ask.ts";
import type { SetupContext, SetupStep } from "./step.ts";

const ttlAnswerSchema = z
  .string()
  .trim()
  .regex(/^\d+$/, CACHE_TTL_MESSAGE)
  .transform(Number)
  .pipe(cacheTtlSecondsSchema);

type OptionalTextKey =
  "auth0_domain" | "email_from" | "app_name" | "public_url";

/** 省略できる文字列の設定を決める。空の回答なら設定を消す。 */
async function askOptional(
  ctx: SetupContext,
  key: OptionalTextKey,
  question: {
    id: AnswerId;
    message: string;
    schema: z.ZodType<string, string>;
  },
): Promise<void> {
  const { settings } = ctx.config;
  const value = await askText<string | undefined>(ctx, {
    ...question,
    schema: emptyAsUnset(question.schema),
    initialValue: settings[key] ?? "",
  });
  if (value === undefined) {
    delete settings[key];
  } else {
    settings[key] = value;
  }
}

/** Auth0 はドメインと Client ID の両方がそろって初めて使える。 */
async function askAuth0(ctx: SetupContext): Promise<void> {
  const { settings } = ctx.config;
  await askOptional(ctx, "auth0_domain", {
    id: "auth0Domain",
    message: "Auth0 のドメイン（任意。使わない場合は空のまま Enter）",
    schema: auth0DomainSchema,
  });
  if (settings.auth0_domain === undefined) {
    if (ctx.answers.auth0ClientId) {
      throw new CliError(
        "Auth0 の Client ID を指定する場合は、--auth0-domain も指定してください。",
      );
    }
    delete settings.auth0_client_id;
    return;
  }
  settings.auth0_client_id = await askText(ctx, {
    id: "auth0ClientId",
    message: "Auth0 の Client ID",
    schema: textSchema,
    initialValue: settings.auth0_client_id,
  });
}

/** メールの送信元と、メール確認の要否を決める。 */
async function askEmail(ctx: SetupContext): Promise<void> {
  const { settings } = ctx.config;
  await askOptional(ctx, "email_from", {
    id: "emailFrom",
    message: "メールの送信元アドレス（任意。メールを使わない場合は空）",
    schema: emailFromSchema,
  });
  await askOptional(ctx, "app_name", {
    id: "appName",
    message: "メールに表示するアプリ名（任意。空なら SheetDB）",
    schema: appNameSchema,
  });
  await askOptional(ctx, "public_url", {
    id: "publicUrl",
    message:
      "API の公開 URL（任意。ベースパスまで含める。例: https://example.com/parse）",
    schema: urlSchema,
  });

  const canSend =
    settings.email_from !== undefined && settings.public_url !== undefined;
  if (
    !canSend &&
    ctx.interactive &&
    ctx.answers.verifyUserEmails === undefined
  ) {
    settings.verify_user_emails = false;
    return;
  }
  settings.verify_user_emails = await askConfirm(ctx, {
    id: "verifyUserEmails",
    message: "ログインにメールアドレスの確認を必須にしますか？",
    initialValue:
      settings.verify_user_emails ?? CONFIG_DEFAULTS.verify_user_emails,
  });
  // 確認メールを送れないまま必須にすると、登録したユーザーがログインできなくなる
  if (settings.verify_user_emails && !canSend) {
    throw new CliError(
      "メール確認を必須にするには、--email-from と --public-url も指定してください。",
    );
  }
}

/** 任意設定を決める。どの項目も省略でき、既存の設定か既定値を使う。 */
export const settingsStep: SetupStep = {
  id: "settings",
  async run(ctx) {
    const { settings } = ctx.config;

    await askAuth0(ctx);

    settings.cache_ttl_seconds = await askText(ctx, {
      id: "cacheTtlSeconds",
      message: "キャッシュ TTL（秒）",
      schema: ttlAnswerSchema,
      initialValue: String(
        settings.cache_ttl_seconds ?? CONFIG_DEFAULTS.cache_ttl_seconds,
      ),
    });
    settings.allow_create_sheet_via_api = await askConfirm(ctx, {
      id: "allowCreateSheet",
      message: "API からのシート作成を許可しますか？",
      initialValue:
        settings.allow_create_sheet_via_api ??
        CONFIG_DEFAULTS.allow_create_sheet_via_api,
    });
    settings.allow_add_column_via_api = await askConfirm(ctx, {
      id: "allowAddColumn",
      message: "API からのカラム追加を許可しますか？",
      initialValue:
        settings.allow_add_column_via_api ??
        CONFIG_DEFAULTS.allow_add_column_via_api,
    });

    await askEmail(ctx);
  },
};
