import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../env.ts";
import { loadLogLevel, withLogContext } from "../log/index.ts";

export const REQUEST_ID_HEADER = "X-Request-Id";

/** Cloudflare の Ray ID。手元の環境では付かず、任意の値も送れるため、形を確かめる。 */
function requestIdOf(rayId: string | undefined): string {
  return rayId !== undefined && /^[\w-]{1,64}$/.test(rayId)
    ? rayId
    : crypto.randomUUID();
}

/**
 * 要求の処理中に出すログへ要求 ID を付け、同じ値を応答のヘッダーで返す（設計 §10）。
 * すべてのルートとミドルウェアより前に登録すること。
 */
export const requestLog = createMiddleware<AppEnv>(async (c, next) => {
  const requestId = requestIdOf(c.req.header("cf-ray"));
  const level = await loadLogLevel(c.env);
  await withLogContext({ requestId, level }, next);
  c.header(REQUEST_ID_HEADER, requestId);
});
