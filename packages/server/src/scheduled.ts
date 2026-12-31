import { purgeExpiredSessions } from "./auth/index.ts";
import { cacheContextFromEnv, prefetchExpiringSheets } from "./cache/index.ts";
// index.ts は送信用の cloudflare:email も読み込む。ここで使うのはトークンだけなので避ける
import { purgeExpiredEmailTokens } from "./email/tokens.ts";
import type { Bindings } from "./env.ts";
import { loadLogLevel, logError, withLogContext } from "./log/index.ts";

/**
 * Cron Trigger の処理（設計 §5.2）。キャッシュの先回り更新と、期限切れの
 * セッション・メールトークンの削除を行う。1 つが失敗しても残りは続ける。
 */
export async function scheduled(
  _controller: ScheduledController,
  env: Bindings,
  executionCtx: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  const ctx = cacheContextFromEnv(env, (promise) => {
    executionCtx.waitUntil(promise);
  });
  const run = async (name: string, job: () => Promise<unknown>) => {
    try {
      await job();
    } catch (error) {
      logError("scheduled_job_failed", error, { job: name });
    }
  };
  await withLogContext({ level: await loadLogLevel(env) }, () =>
    Promise.all([
      run("prefetch_caches", () => prefetchExpiringSheets(ctx)),
      run("purge_sessions", () => purgeExpiredSessions(ctx.db)),
      run("purge_email_tokens", () => purgeExpiredEmailTokens(ctx.db)),
    ]),
  );
}
