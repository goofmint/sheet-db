import {
  type ColumnMetadata,
  type ColumnType,
  PARSE_ERROR_CODES,
} from "@sheetdb/shared";
import { z } from "zod";

/**
 * セルの値と Parse の JSON 形式を相互に変換する（設計 §2.2）。
 * Sheets API は `UNFORMATTED_VALUE` で読み、`RAW` で書くことを前提とする。
 */

/** Sheets API とやり取りするセルの値。空セルは空文字で表す。 */
export type CellValue = string | number | boolean;

const numberSchema = z.number();
const dateSchema = z.object({
  __type: z.literal("Date"),
  iso: z.string().transform((text, context) => {
    const iso = normalizeIso(text, false);
    if (iso !== undefined) return iso;
    context.addIssue({ code: "custom", message: "invalid date" });
    return z.NEVER;
  }),
});
const pointerSchema = z.object({
  __type: z.literal("Pointer"),
  className: z.string().min(1),
  objectId: z.string().min(1),
});
const fileSchema = z.object({
  __type: z.literal("File"),
  name: z.string().min(1),
  url: z.string().optional(),
});
export const geoPointSchema = z.object({
  __type: z.literal("GeoPoint"),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

export type ParseDate = z.output<typeof dateSchema>;
export type ParsePointer = z.output<typeof pointerSchema>;
export type ParseFile = z.output<typeof fileSchema>;
export type ParseGeoPoint = z.output<typeof geoPointSchema>;

/** セルから復元した値（Parse の JSON 形式）。 */
export type ParseValue =
  | string
  | number
  | boolean
  | ParseDate
  | ParsePointer
  | ParseFile
  | ParseGeoPoint
  | unknown[]
  | Record<string, unknown>;

/** カラム名からメタデータを引く表。 */
export type ColumnMetadataMap = Readonly<
  Record<string, ColumnMetadata | undefined>
>;

/** 値を変換できないときのエラー。メッセージに値そのものは含めない。 */
export class ValueCodecError extends Error {
  override readonly name = "ValueCodecError";
  readonly code = PARSE_ERROR_CODES.IncorrectType;
  readonly reason: string;
  readonly column: string | undefined;

  constructor(reason: string, column?: string) {
    super(column === undefined ? reason : `${column}: ${reason}`);
    this.reason = reason;
    this.column = column;
  }
}

export interface DecodedRow {
  /** 値のあるカラムだけを持つ。空セルと変換できなかったセルは含まない。 */
  values: Record<string, ParseValue>;
  errors: ValueCodecError[];
}

const NUMBER_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** 再帰でスタックを使い切らないための、配列・オブジェクトの入れ子の上限。 */
const MAX_DEPTH = 100;

/** API では `Date` 型ではなく ISO 文字列で表すカラム（設計 §4.1）。 */
const TIMESTAMP_COLUMNS: readonly string[] = ["createdAt", "updatedAt"];

/** 値をセルに変換する。`type` を渡すと、値の型が一致しない場合にエラーにする。 */
export function encodeCell(value: unknown, type?: ColumnType): CellValue {
  if (value === null || value === undefined) return "";
  const { type: actual, value: normalized } = classify(value);
  if (type !== undefined && actual !== type) throw mismatch(type);
  switch (typeof normalized) {
    case "string":
    case "number":
    case "boolean":
      return normalized;
    default:
      return actual === "date"
        ? (normalized as ParseDate).iso
        : JSON.stringify(normalized);
  }
}

/**
 * セルを値に変換する。空セルは `undefined`。
 * `type` が無ければ内容から推定し、この場合はエラーにならない。
 */
export function decodeCell(
  cell: CellValue | null | undefined,
  type?: ColumnType,
): ParseValue | undefined {
  if (cell === null || cell === undefined || cell === "") return undefined;
  return type === undefined ? decodeUntyped(cell) : decodeTyped(cell, type);
}

/** 新規カラムの 2 行目に書く `type` を値から決める。値が無ければ `undefined`。 */
export function inferColumnType(value: unknown): ColumnType | undefined {
  if (value === null || value === undefined) return undefined;
  return classify(value).type;
}

/**
 * オブジェクトを `columns` の並びのセル配列に変換する。値の無いカラムは空セルになる。
 * `columns` に無いキーは黙って捨てず、エラーにする。
 */
export function encodeRow(
  values: Readonly<Record<string, unknown>>,
  columns: readonly string[],
  metadata: ColumnMetadataMap = {},
): CellValue[] {
  const known = new Set(columns);
  for (const key of Object.keys(values)) {
    if (!known.has(key)) throw new ValueCodecError("unknown column", key);
  }
  return columns.map((column) =>
    withColumn(column, () => {
      const value = Object.hasOwn(values, column) ? values[column] : undefined;
      return isTimestampColumn(column)
        ? encodeTimestamp(value)
        : encodeCell(value, columnType(metadata, column));
    }),
  );
}

/** セル配列をオブジェクトに変換する。Sheets API が省略した末尾の空セルは値なしとして扱う。 */
export function decodeRow(
  cells: readonly (CellValue | null | undefined)[],
  columns: readonly string[],
  metadata: ColumnMetadataMap = {},
): DecodedRow {
  const entries: [string, ParseValue][] = [];
  const errors: ValueCodecError[] = [];
  columns.forEach((column, index) => {
    if (column === "") return;
    try {
      const value = withColumn(column, () =>
        isTimestampColumn(column)
          ? decodeTimestamp(cells[index])
          : decodeCell(cells[index], columnType(metadata, column)),
      );
      if (value !== undefined) entries.push([column, value]);
    } catch (error) {
      if (!(error instanceof ValueCodecError)) throw error;
      errors.push(error);
    }
  });
  // `__proto__` という名前のカラムも通常のキーとして扱うため fromEntries を使う
  return { values: Object.fromEntries(entries), errors };
}

function decodeUntyped(cell: CellValue): ParseValue {
  if (typeof cell !== "string") return cell;
  if (cell.startsWith("{") || cell.startsWith("[")) {
    try {
      return parseStructured(cell).value;
    } catch {
      return cell;
    }
  }
  const iso = normalizeIso(cell, true);
  return iso === undefined ? cell : { __type: "Date", iso };
}

function decodeTyped(cell: CellValue, type: ColumnType): ParseValue {
  switch (type) {
    case "string":
      return typeof cell === "boolean"
        ? cell
          ? "TRUE"
          : "FALSE"
        : String(cell);
    case "number": {
      if (typeof cell === "number") return cell;
      const text = typeof cell === "string" ? cell.trim() : "";
      const parsed = NUMBER_PATTERN.test(text) ? Number(text) : NaN;
      if (!Number.isFinite(parsed)) throw mismatch(type);
      return parsed;
    }
    case "boolean": {
      const text = String(cell).trim().toUpperCase();
      if (typeof cell === "number" || (text !== "TRUE" && text !== "FALSE")) {
        throw mismatch(type);
      }
      return text === "TRUE";
    }
    case "date": {
      const iso =
        typeof cell === "string" ? normalizeIso(cell.trim(), false) : undefined;
      if (iso === undefined) throw mismatch(type);
      return { __type: "Date", iso };
    }
    default: {
      if (typeof cell !== "string") throw mismatch(type);
      const parsed = parseStructured(cell);
      if (parsed.type !== type) throw mismatch(type);
      return parsed.value;
    }
  }
}

interface Classified {
  type: ColumnType;
  value: ParseValue;
}

/** 値の型を判定する。`__type` 付きの値は、入れ子も含めて検証し保存形式に整える。 */
function classify(value: unknown, depth = 0): Classified {
  if (typeof value === "string") return { type: "string", value };
  if (typeof value === "boolean") return { type: "boolean", value };
  if (typeof value === "number") {
    if (!numberSchema.safeParse(value).success) {
      throw new ValueCodecError("number must be finite");
    }
    return { type: "number", value };
  }
  if (depth > MAX_DEPTH) {
    throw new ValueCodecError("value is nested too deeply");
  }
  if (Array.isArray(value)) {
    return {
      type: "array",
      value: value.map((child) => normalizeNested(child, depth + 1)),
    };
  }
  if (!isPlainObject(value)) throw new ValueCodecError("unsupported value");
  switch (value.__type) {
    case "Date":
      return { type: "date", value: validate(dateSchema, value, "date") };
    case "Pointer":
      return {
        type: "pointer",
        value: validate(pointerSchema, value, "pointer"),
      };
    case "File":
      return { type: "file", value: validate(fileSchema, value, "file") };
    case "GeoPoint":
      return {
        type: "geopoint",
        value: validate(geoPointSchema, value, "geopoint"),
      };
    default:
      return {
        type: "object",
        value: Object.fromEntries(
          Object.entries(value).map(([key, child]) => [
            key,
            normalizeNested(child, depth + 1),
          ]),
        ),
      };
  }
}

/** 配列・オブジェクトの中では null を値として残す。undefined の扱いは JSON に従う。 */
function normalizeNested(value: unknown, depth: number): unknown {
  return value === null || value === undefined
    ? value
    : classify(value, depth).value;
}

function validate<T>(
  schema: z.ZodType<T>,
  value: unknown,
  type: ColumnType,
): T {
  const result = schema.safeParse(value);
  // ZodError は入力の内容を含みうるため、cause にも残さない
  if (!result.success) throw mismatch(type);
  return result.data;
}

function parseStructured(text: string): Classified {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // SyntaxError のメッセージはセルの内容を含むため、cause にも残さない
    throw new ValueCodecError("invalid JSON");
  }
  return classify(parsed);
}

/** ISO 8601 の日時を UTC に正規化する。日時として無効なら `undefined`。 */
function normalizeIso(
  text: string,
  requireTimeZone: boolean,
): string | undefined {
  const match = ISO_PATTERN.exec(text);
  if (!match) return undefined;
  const [, year, month, day, zone] = match;
  if (requireTimeZone && zone === undefined) return undefined;
  // Date は 2 月 30 日を 3 月に繰り越すため、日付の実在を先に確かめる
  const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.getUTCDate() !== Number(day)) {
    return undefined;
  }
  const time = Date.parse(
    zone === undefined && text.includes("T") ? `${text}Z` : text,
  );
  if (Number.isNaN(time)) return undefined;
  const iso = new Date(time).toISOString();
  // UTC への変換で 4 桁の年を外れると拡張表記になり、読み戻せない
  return ISO_PATTERN.test(iso) ? iso : undefined;
}

function encodeTimestamp(value: unknown): CellValue {
  return encodeCell(
    typeof value === "string" ? { __type: "Date", iso: value } : value,
    "date",
  );
}

function decodeTimestamp(
  cell: CellValue | null | undefined,
): string | undefined {
  return (decodeCell(cell, "date") as ParseDate | undefined)?.iso;
}

function isTimestampColumn(column: string): boolean {
  return TIMESTAMP_COLUMNS.includes(column);
}

function columnType(
  metadata: ColumnMetadataMap,
  column: string,
): ColumnType | undefined {
  return Object.hasOwn(metadata, column) ? metadata[column]?.type : undefined;
}

/** `convert` が投げる ValueCodecError に、カラム名を付ける。 */
export function withColumn<T>(column: string, convert: () => T): T {
  try {
    return convert();
  } catch (error) {
    if (!(error instanceof ValueCodecError)) throw error;
    throw new ValueCodecError(error.reason, column);
  }
}

function mismatch(type: ColumnType): ValueCodecError {
  return new ValueCodecError(`value is not a valid ${type}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
