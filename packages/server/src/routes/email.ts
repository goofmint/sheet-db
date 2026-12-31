import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { cacheContextFromHono } from "../cache/index.ts";
import { getConfig } from "../config/index.ts";
import {
  sendPasswordResetEmail,
  sendVerificationEmail,
} from "../email/templates.ts";
import {
  emailMissing,
  emailNotFound,
  errorResponse,
  handleValidation,
  operationForbidden,
} from "../errors/index.ts";
import { logError } from "../log/index.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { findUser } from "../users/index.ts";

// 欠落と空文字列は、142 ではなく Parse と同じ 204 にするため、ハンドラで検証する
const EmailRequestSchema = z.object({
  email: z.string().nullish().openapi({
    description: "登録したメールアドレス（必須）",
    example: "alice@example.com",
  }),
});

const request = {
  body: {
    required: true,
    content: { "application/json": { schema: EmailRequestSchema } },
  },
};
const accepted = {
  description: "受け付けた。メールは応答の後に送る",
  content: { "application/json": { schema: z.object({}) } },
};
const commonErrors = {
  403: errorResponse(119),
  415: errorResponse(142),
  500: errorResponse(1),
};

const passwordResetRoute = createRoute({
  method: "post",
  path: "/requestPasswordReset",
  summary: "パスワード再設定メールの送信",
  description:
    "メールアドレスの登録の有無を明かさないよう、該当するユーザーがいなくても 200 を返す。マスターキー付きの場合だけ 205 を返す。",
  request,
  responses: {
    200: accepted,
    400: errorResponse(111, 142, 204, 205),
    ...commonErrors,
  },
});

const verificationEmailRoute = createRoute({
  method: "post",
  path: "/verificationEmailRequest",
  summary: "確認メールの再送",
  description:
    "確認済みのユーザーには送らずに 200 を返す。設定 `verify_user_emails` が false なら 119。",
  request,
  responses: {
    200: accepted,
    400: errorResponse(111, 119, 142, 204, 205),
    ...commonErrors,
  },
});

/** メールの送信を依頼するルート（設計 §4.2、§6.3）。リンク先は email-pages.ts にある。 */
export const email = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
})
  .openapi(passwordResetRoute, async (c) => {
    const { email: address } = c.req.valid("json");
    if (!address) throw emailMissing();

    const ctx = cacheContextFromHono(c);
    const user = await findUser(ctx, { email: address });
    if (user) {
      // 応答時間や送信の失敗から登録の有無を推測されないよう、応答の後に処理する
      ctx.waitUntil(
        sendPasswordResetEmail(ctx.db, c.env, {
          userObjectId: user.objectId,
          email: address,
        }).catch((error: unknown) => {
          logError("email_send_failed", error);
        }),
      );
    } else if (c.var.parse.isMaster) {
      throw emailNotFound();
    }
    return c.json({}, 200);
  })
  .openapi(verificationEmailRoute, async (c) => {
    const { email: address } = c.req.valid("json");
    if (!address) throw emailMissing();

    const ctx = cacheContextFromHono(c);
    if (!(await getConfig(ctx.db, c.env, "verify_user_emails"))) {
      throw operationForbidden("Email verification is disabled.");
    }
    const user = await findUser(ctx, { email: address });
    if (!user) throw emailNotFound();
    if (user.emailVerified !== true) {
      ctx.waitUntil(
        sendVerificationEmail(ctx.db, c.env, {
          userObjectId: user.objectId,
          email: address,
        }).catch((error: unknown) => {
          logError("email_send_failed", error);
        }),
      );
    }
    return c.json({}, 200);
  });
