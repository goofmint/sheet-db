import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { getConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import type { AppEnv } from "../env.ts";
import { requestLimitExceeded } from "../errors/index.ts";
import { CLIENT_IP_HEADER } from "./parse-headers.ts";
import type { ParseEnv } from "./parse.ts";
import { findSession } from "./session.ts";

/** 制限の期間（秒）。wrangler.toml の `[[ratelimits]]` の `period` と合わせる。 */
export const RATE_LIMIT_PERIOD_SECONDS = 60;

/** 1 リクエストとして数え、上限を超えていたら 155（HTTP 429）で拒否する。 */
async function countRequest<E extends AppEnv>(
  c: Context<E>,
  resolveKey: () => string | Promise<string>,
): Promise<void> {
  const limiter = c.env.RATE_LIMITER;
  if (
    !limiter ||
    !(await getConfig(createDb(c.env.DB), c.env, "rate_limit_enabled"))
  ) {
    return;
  }
  const { success } = await limiter.limit({ key: await resolveKey() });
  if (!success) {
    c.header("Retry-After", String(RATE_LIMIT_PERIOD_SECONDS));
    throw requestLimitExceeded();
  }
}

const ipKey = <E extends AppEnv>(c: Context<E>) =>
  `ip:${c.req.header(CLIENT_IP_HEADER) || "unknown"}`;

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
  const { isMaster, sessionToken } = c.var.parse;
  if (!isMaster) {
    await countRequest(c, async () =>
      (await findSession(c)) ? `s:${sessionToken}` : ipKey(c),
    );
  }
  await next();
});

/** `parseAuth` を通らない画面用。常に接続元 IP で数え、カウンターは API と共有する。 */
export const rateLimitByIp = createMiddleware<AppEnv>(async (c, next) => {
  await countRequest(c, () => ipKey(c));
  await next();
});
