import { CONFIG_DEFAULTS, type LogLevel } from "@sheetdb/shared";
import { getConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import type { Bindings } from "../env.ts";

/** 読み出した設定を isolate 内で使い回す時間（ミリ秒）。 */
export const LOG_SETTINGS_TTL_MS = 60_000;

/** ログの設定の読み出しに使うバインディング。 */
export type LogEnv = Pick<Bindings, "DB" | "CONFIG_ENCRYPTION_KEY">;

/** 設定を返す。D1 を読む回数を抑えるため、結果は失敗も含めて一定時間使い回す。 */
function cachedConfig<K extends "log_level" | "log_retention_days">(key: K) {
  const read = (env: LogEnv) => getConfig(createDb(env.DB), env, key);
  type Outcome = PromiseSettledResult<Awaited<ReturnType<typeof read>>>;
  let cached: { outcome: Outcome; expiresAt: number } | undefined;
  return {
    async load(env: LogEnv, now: number) {
      if (!cached || now >= cached.expiresAt) {
        const [outcome] = await Promise.allSettled([read(env)]);
        cached = { outcome, expiresAt: now + LOG_SETTINGS_TTL_MS };
      }
      const { outcome } = cached;
      if (outcome.status === "rejected") throw outcome.reason;
      return outcome.value;
    },
    reset() {
      cached = undefined;
    },
  };
}

const level = cachedConfig("log_level");
const retentionDays = cachedConfig("log_retention_days");

/**
 * 設定 `log_level` を返す。読めない場合や値が不正な場合は、要求を失敗させずに既定値とする。
 */
export async function loadLogLevel(
  env: LogEnv,
  now: number = Date.now(),
): Promise<LogLevel> {
  try {
    return await level.load(env, now);
  } catch {
    // マイグレーション前など。原因は、設定を使う処理の側で記録される
    return CONFIG_DEFAULTS.log_level;
  }
}

/**
 * 設定 `log_retention_days` を返す。読めない場合や値が不正な場合は、誤った期間で
 * ログを消さないよう例外にする。
 */
export function loadLogRetentionDays(
  env: LogEnv,
  now: number = Date.now(),
): Promise<number> {
  return retentionDays.load(env, now);
}

/** 使い回している値を破棄する。テスト専用。 */
export function resetLogSettings(): void {
  level.reset();
  retentionDays.reset();
}
