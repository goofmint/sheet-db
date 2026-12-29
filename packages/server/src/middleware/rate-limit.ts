import { createMiddleware } from "hono/factory";
import { getConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { requestLimitExceeded } from "../errors/index.ts";
import { CLIENT_IP_HEADER } from "./parse-headers.ts";
import type { ParseEnv } from "./parse.ts";
import { findSession } from "./session.ts";

/** 制限の期間（秒）。wrangler.toml の `[[ratelimits]]` の `period` と合わせる。 */
export const RATE_LIMIT_PERIOD_SECONDS = 60;

/**
 * クライアントごとにリクエスト数を制限し、超過したら 155（HTTP 429）で拒否する
 * （設計 §4.6）。`parseAuth` の後に登録すること。
 *
 * 検証できたセッションはトークンごと、それ以外は接続元 IP ごとに数える。未検証の
 * トークンをキーにすると、値を変えるだけで制限を避けられるため、必ず検証する。
 * 検証の失敗はここでは拒否せず、セッションを使うルートに任せる。
 * マスターキーのリクエストは制限しない。
 */
export const rateLimit = createMiddleware<ParseEnv>(async (c, next) => {
  const limiter = c.env.RATE_LIMITER;
  const { isMaster, sessionToken } = c.var.parse;
  if (
    limiter &&
    !isMaster &&
    (await getConfig(createDb(c.env.DB), c.env, "rate_limit_enabled"))
  ) {
    const key = (await findSession(c))
      ? `s:${sessionToken}`
      : `ip:${c.req.header(CLIENT_IP_HEADER) || "unknown"}`;
    const { success } = await limiter.limit({ key });
    if (!success) {
      c.header("Retry-After", String(RATE_LIMIT_PERIOD_SECONDS));
      throw requestLimitExceeded();
    }
  }
  await next();
});
