import { purgeExpiredSessions } from "./auth/index.ts";
import { cacheContextFromEnv, prefetchExpiringSheets } from "./cache/index.ts";
// index.ts は送信用の cloudflare:email も読み込む。ここで使うのはトークンだけなので避ける
import { purgeExpiredEmailTokens } from "./email/tokens.ts";
import type { Bindings } from "./env.ts";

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
  const run = async (name: string, job: Promise<unknown>) => {
    try {
      await job;
    } catch (error) {
      // メッセージは秘匿情報やシートの内容を含みうるため、種類だけを残す
      const kind = error instanceof Error ? error.name : "unknown";
      console.error(`定期処理に失敗しました: ${name} (${kind})`);
    }
  };
  await Promise.all([
    run("キャッシュの先回り更新", prefetchExpiringSheets(ctx)),
    run("期限切れセッションの削除", purgeExpiredSessions(ctx.db)),
    run("期限切れメールトークンの削除", purgeExpiredEmailTokens(ctx.db)),
  ]);
}
