import {
  PARSE_ERROR_CODES,
  type ColumnMetadata,
  type ColumnType,
} from "@sheetdb/shared";
import { z } from "zod";

export type ValidationMode = "create" | "update";

export interface ValidationIssue {
  column: string;
  code:
    | typeof PARSE_ERROR_CODES.IncorrectType
    | typeof PARSE_ERROR_CODES.ValidationError;
  message: string;
}

export type ValidationResult =
  | { ok: true; values: Record<string, unknown> }
  | { ok: false; errors: ValidationIssue[] };

/** 型ごとの、復元済みの値（設計 §2.2 の「JSON 値」、または `Date`）の形式。 */
const VALUE_SCHEMAS: Record<ColumnType, z.ZodType> = {
  string: z.string(),
  number: z.number(),
  boolean: z.boolean(),
  date: z.union([
    z.date(),
    z.object({ __type: z.literal("Date"), iso: z.iso.datetime() }),
  ]),
  array: z.array(z.unknown()),
  // `__type` は他の型、`__op` は未適用の操作なので、通常のオブジェクトとは区別する
  object: z
    .record(z.string(), z.unknown())
    .refine((value) => !("__type" in value) && !("__op" in value)),
  pointer: z.object({
    __type: z.literal("Pointer"),
    className: z.string().min(1),
    objectId: z.string().min(1),
  }),
  file: z.object({
    __type: z.literal("File"),
    name: z.string().min(1),
    url: z.string().optional(),
  }),
  geopoint: z.object({
    __type: z.literal("GeoPoint"),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  }),
};

const deleteOperationSchema = z.object({ __op: z.literal("Delete") });

/** `Delete` 操作を、値が無いことを表す `null` にする。 */
function normalizeDelete(value: unknown): unknown {
  return deleteOperationSchema.safeParse(value).success ? null : value;
}

/** `min` / `max` の比較対象。対象外の型なら `undefined`。 */
function measure(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  // UTF-16 の長さではなくコードポイント数を文字数とする
  if (typeof value === "string") return Array.from(value).length;
  if (Array.isArray(value)) return value.length;
  return undefined;
}

function validateValue(
  column: string,
  value: unknown,
  { type, min, max, format }: ColumnMetadata,
): ValidationIssue[] {
  if (type !== undefined && !VALUE_SCHEMAS[type].safeParse(value).success) {
    return [
      {
        column,
        code: PARSE_ERROR_CODES.IncorrectType,
        message: `${column} must be a valid ${type}.`,
      },
    ];
  }

  const messages: string[] = [];
  const size = measure(value);
  const subject = typeof value === "number" ? column : `Length of ${column}`;
  if (size !== undefined && min !== undefined && size < min) {
    messages.push(`${subject} must be at least ${min}.`);
  }
  if (size !== undefined && max !== undefined && size > max) {
    messages.push(`${subject} must be at most ${max}.`);
  }
  if (
    typeof value === "string" &&
    format !== undefined &&
    !new RegExp(format).test(value)
  ) {
    messages.push(`${column} does not match the required format.`);
  }
  return messages.map((message) => ({
    column,
    code: PARSE_ERROR_CODES.ValidationError,
    message,
  }));
}

/**
 * 書き込む値をメタデータに従って検証し、作成時は既定値を適用する。
 *
 * - `Delete` 操作は値の削除とみなし、結果では `null`（空セル）にする。
 *   それ以外の `__op` は、呼び出し側で適用後の値にしてから渡す。
 * - 更新で `values` に含まれないカラムは変更しないものとして検証しない。
 * - `unique` はキャッシュの検索が必要なため、ここでは検証しない。
 * - メタデータの無いカラムの値はそのまま返す。`values` は変更しない。
 */
export function validateObject(
  values: Record<string, unknown>,
  metadata: Record<string, ColumnMetadata>,
  { mode }: { mode: ValidationMode },
): ValidationResult {
  const result = new Map<string, unknown>(
    Object.entries(values).map(([column, value]) => [
      column,
      normalizeDelete(value),
    ]),
  );
  const errors: ValidationIssue[] = [];

  for (const [column, definition] of Object.entries(metadata)) {
    if (mode === "update" && !result.has(column)) continue;

    let value = result.get(column) ?? null;
    if (value === null && mode === "create") {
      value = normalizeDelete(structuredClone(definition.default)) ?? null;
      if (value !== null) result.set(column, value);
    }
    if (value !== null) {
      errors.push(...validateValue(column, value, definition));
    } else if (definition.required) {
      errors.push({
        column,
        code: PARSE_ERROR_CODES.ValidationError,
        message: `${column} is required.`,
      });
    }
  }

  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, values: Object.fromEntries(result) };
}
