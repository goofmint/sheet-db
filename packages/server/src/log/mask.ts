import { describeError } from "./describe-error.ts";

export const REDACTED = "[REDACTED]";
const MAX_DEPTH = 5;

/**
 * 秘匿情報を持つキーか。大文字小文字と区切り文字の違いを無視し、`accessToken` や
 * `X-Parse-Master-Key` のように、語が前後に付いたものも含める。
 */
function isSensitiveKey(key: string): boolean {
  return /token|secret|password|authorization|key(?:id)?$/.test(
    key.toLowerCase().replace(/[^a-z0-9]/g, ""),
  );
}

/** 文字列に含まれる URL から、クエリ文字列とフラグメントを落とす。 */
function stripUrlQuery(text: string): string {
  return text.replace(/(\bhttps?:\/\/[^\s?#"']*)[?#][^\s"']*/gi, "$1");
}

/**
 * ログに出す値から秘匿情報を除く（設計 §10.3）。例外は `describeError` の項目にする。
 * ログの出力で要求を失敗させないよう、JSON にできない値も置き換える。
 */
export function maskSensitive(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return stripUrlQuery(value);
  if (typeof value === "bigint") return String(value);
  // 残すと、JSON にするときに `toJSON` として呼ばれうる
  if (typeof value === "function") return undefined;
  if (typeof value !== "object" || value === null || value instanceof Date) {
    return value;
  }
  if (value instanceof URL) return stripUrlQuery(value.href);
  // 循環参照もここで止まる
  if (depth >= MAX_DEPTH) return "[TRUNCATED]";
  if (Array.isArray(value)) {
    return value.map((item) => maskSensitive(item, depth + 1));
  }
  const entries = Object.entries(
    value instanceof Error ? describeError(value) : value,
  );
  return Object.fromEntries(
    entries.map(([key, item]) => [
      key,
      isSensitiveKey(key) && item !== undefined
        ? REDACTED
        : maskSensitive(item, depth + 1),
    ]),
  );
}
