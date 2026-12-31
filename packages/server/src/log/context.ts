import { AsyncLocalStorage } from "node:async_hooks";
import { CONFIG_DEFAULTS, type LogLevel } from "@sheetdb/shared";

/** 1 つの要求の処理中に出すログで共有する値。Durable Object にも渡す。 */
export interface LogContext {
  requestId?: string | undefined;
  level: LogLevel;
}

const storage = new AsyncLocalStorage<LogContext>();

/** `run` と、そこから始めた非同期処理（`waitUntil` を含む）のログに `context` を使う。 */
export function withLogContext<T>(context: LogContext, run: () => T): T {
  return storage.run(context, run);
}

/** 現在の値。`withLogContext` の外では、要求 ID 無しの既定のレベルになる。 */
export function currentLogContext(): LogContext {
  return storage.getStore() ?? { level: CONFIG_DEFAULTS.log_level };
}
