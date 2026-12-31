import { LOG_LEVELS, type LogLevel } from "@sheetdb/shared";
import { currentLogContext } from "./context.ts";
import { describeError } from "./describe-error.ts";
import { maskSensitive } from "./mask.ts";

export {
  currentLogContext,
  type LogContext,
  withLogContext,
} from "./context.ts";
export { loadLogLevel } from "./level.ts";

/** ログのイベント名。追加したら設計 §10.2 の一覧にも載せる。 */
export type LogEvent =
  | "internal_error"
  | "sheets_api_error"
  | "google_auth_error"
  | "storage_error"
  | "cache_refresh_failed"
  | "cache_write_failed"
  | "email_send_failed"
  | "email_delivery_disabled"
  | "file_upload_failed"
  | "file_cleanup_failed"
  | "file_delete_failed"
  | "batch_element_failed"
  | "scheduled_job_failed";

/** ログの任意の項目（設計 §10.1）。値は出力の前にマスクされる。 */
export interface LogFields {
  className?: string;
  sheetName?: string;
  durationMs?: number;
  status?: number;
  [key: string]: unknown;
}

/** 1 行 1 JSON で出力する。Workers Logs は各項目を検索できる形で取り込む。 */
export function log(
  level: LogLevel,
  event: LogEvent,
  fields: LogFields = {},
): void {
  const context = currentLogContext();
  if (LOG_LEVELS.indexOf(level) < LOG_LEVELS.indexOf(context.level)) return;

  const { requestId } = context;
  const line = JSON.stringify({
    ...(maskSensitive(fields) as Record<string, unknown>),
    // 必須の項目は `fields` で上書きさせない
    level,
    event,
    ts: new Date().toISOString(),
    ...(requestId !== undefined && { requestId }),
  });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

/** 例外を伴う失敗を `error` で記録する。例外は、出してよい項目だけになる。 */
export function logError(
  event: LogEvent,
  error: unknown,
  fields: LogFields = {},
): void {
  log("error", event, { ...fields, ...describeError(error) });
}
