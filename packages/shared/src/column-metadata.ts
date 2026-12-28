/** カラムメタデータの `type` に指定できる値（設計 §2.1.1）。 */
export const COLUMN_TYPES = [
  "string",
  "number",
  "boolean",
  "date",
  "array",
  "object",
  "pointer",
  "file",
  "geopoint",
] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

/** カラムメタデータ（2 行目の JSON）で使えるキー（設計 §2.1.1）。 */
export const COLUMN_METADATA_KEYS = [
  "type",
  "required",
  "unique",
  "default",
  "min",
  "max",
  "format",
] as const;
export type ColumnMetadataKey = (typeof COLUMN_METADATA_KEYS)[number];

/** 2 行目のセルに置く JSON。空セルは制約なしで、すべてのキーを省略できる。 */
export interface ColumnMetadata {
  type?: ColumnType;
  /** 作成時に必須。`Delete` 操作による削除も拒否する。 */
  required?: boolean;
  /** シート内で一意。 */
  unique?: boolean;
  /** 作成時に値が無ければ適用する値。 */
  default?: unknown;
  /** `number` は値、`string` は文字数、`array` は要素数の下限。 */
  min?: number;
  /** `number` は値、`string` は文字数、`array` は要素数の上限。 */
  max?: number;
  /** `string` に対する正規表現。 */
  format?: string;
}

/** 文字列がカラム型の名前かどうかを返す。 */
export function isColumnType(value: string): value is ColumnType {
  return (COLUMN_TYPES as readonly string[]).includes(value);
}
