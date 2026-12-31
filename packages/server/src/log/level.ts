import { CONFIG_DEFAULTS, type LogLevel } from "@sheetdb/shared";
import { getConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import type { Bindings } from "../env.ts";

/** 読み出したレベルを isolate 内で使い回す時間（ミリ秒）。 */
export const LOG_LEVEL_TTL_MS = 60_000;

let cached: { level: LogLevel; expiresAt: number } | undefined;

/**
 * 設定 `log_level` を返す。読めない場合や値が不正な場合は、要求を失敗させずに既定値とする。
 * 要求のたびに D1 を読まないよう、結果は失敗も含めて一定時間使い回す。
 */
export async function loadLogLevel(
  env: Pick<Bindings, "DB" | "CONFIG_ENCRYPTION_KEY">,
  now: number = Date.now(),
): Promise<LogLevel> {
  if (cached && now < cached.expiresAt) return cached.level;
  let level: LogLevel = CONFIG_DEFAULTS.log_level;
  try {
    level = await getConfig(createDb(env.DB), env, "log_level");
  } catch {
    // マイグレーション前など。原因は、設定を使う処理の側で記録される
  }
  cached = { level, expiresAt: now + LOG_LEVEL_TTL_MS };
  return level;
}

/** 使い回している値を破棄する。テスト専用。 */
export function resetLogLevel(): void {
  cached = undefined;
}
