import { purgeExpiredSessions } from "./auth/index.ts";
import { cacheContextFromEnv, prefetchExpiringSheets } from "./cache/index.ts";
// index.ts は送信用の cloudflare:email も読み込む。ここで使うのはトークンだけなので避ける
import { purgeExpiredEmailTokens } from "./email/tokens.ts";
import { getConfig } from "./config/index.ts";
import type { Bindings } from "./env.ts";
import { loadLogLevel, logError, withStoredLogs } from "./log/index.ts";
import { purgeOldLogs } from "./log/store.ts";

/**
 * Cron Trigger の処理（設計 §5.2）。キャッシュの先回り更新と、期限切れの
 * セッション・メールトークン・ログの削除を行う。1 つが失敗しても残りは続ける。
 */
export async function scheduled(
  _controller: ScheduledController,
  env: Bindings,
  executionCtx: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  const waitUntil = (promise: Promise<unknown>) => {
    executionCtx.waitUntil(promise);
  };
  const ctx = cacheContextFromEnv(env, waitUntil);
  const run = async (name: string, job: () => Promise<unknown>) => {
    try {
      await job();
    } catch (error) {
      logError("scheduled_job_failed", error, { job: name });
    }
  };
  const level = await loadLogLevel(env);
  await withStoredLogs({ level }, { d1: env.DB, waitUntil }, () =>
    Promise.all([
      run("prefetch_caches", () => prefetchExpiringSheets(ctx)),
      run("purge_sessions", () => purgeExpiredSessions(ctx.db)),
      run("purge_email_tokens", () => purgeExpiredEmailTokens(ctx.db)),
      run("purge_logs", async () =>
        purgeOldLogs(
          ctx.db,
          await getConfig(ctx.db, env, "log_retention_days"),
        ),
      ),
    ]),
  );
}
