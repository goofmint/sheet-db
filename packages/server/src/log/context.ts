import { AsyncLocalStorage } from "node:async_hooks";
import { CONFIG_DEFAULTS, type LogLevel } from "@sheetdb/shared";

/**
 * 1 つの要求の処理中に出すログで共有する値。Durable Object に RPC で渡すため、
 * 関数など複製できない値を入れない。
 */
export interface LogContext {
  requestId?: string | undefined;
  level: LogLevel;
}

/** 保存するログ 1 件。`fields` はマスク済みで、ほかの項目と重なるキーを含まない。 */
export interface LogEntry {
  ts: number;
  level: LogLevel;
  event: string;
  requestId?: string | undefined;
  fields: Record<string, unknown>;
}

/** 出力したログの受け取り先。 */
export type LogSink = (entry: LogEntry) => void;

const storage = new AsyncLocalStorage<{
  context: LogContext;
  sink?: LogSink | undefined;
}>();

/**
 * `run` と、そこから始めた非同期処理（`waitUntil` を含む）のログに `context` を使う。
 * `sink` を渡すと、出力したログを 1 件ずつ渡す。
 */
export function withLogContext<T>(
  context: LogContext,
  run: () => T,
  sink?: LogSink,
): T {
  return storage.run({ context, sink }, run);
}

/** 現在の値。`withLogContext` の外では、要求 ID 無しの既定のレベルになる。 */
export function currentLogContext(): LogContext {
  return storage.getStore()?.context ?? { level: CONFIG_DEFAULTS.log_level };
}

/** 現在の受け取り先。無ければ、ログは `console` に出るだけになる。 */
export function currentLogSink(): LogSink | undefined {
  return storage.getStore()?.sink;
}
