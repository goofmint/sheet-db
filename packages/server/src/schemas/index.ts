import {
  type ColumnMetadata,
  type ColumnType,
  isReservedColumn,
} from "@sheetdb/shared";
import { invalidClassName, objectNotFound } from "../errors/index.ts";
import {
  isValidSheetName,
  readHeaders,
  type SheetHeader,
  type SheetsClient,
} from "../sheets/index.ts";

/** SheetDB の型に対応する Parse の型名。 */
const PARSE_TYPES = {
  string: "String",
  number: "Number",
  boolean: "Boolean",
  date: "Date",
  array: "Array",
  object: "Object",
  pointer: "Pointer",
  file: "File",
  geopoint: "GeoPoint",
} as const satisfies Record<ColumnType, string>;

/** 応答に現れる型名。`ACL` は 9 つの ACL カラムをまとめたフィールドだけに使う。 */
export const PARSE_FIELD_TYPES = [
  ...Object.values(PARSE_TYPES),
  "ACL",
] as const;
export type ParseFieldType = (typeof PARSE_FIELD_TYPES)[number];

export interface ParseSchemaField {
  /** 2 行目に型の指定が無いカラムでは省略する。 */
  type?: ParseFieldType;
  /** 必須のときだけ付ける。 */
  required?: true;
  defaultValue?: unknown;
}

export interface ParseSchema {
  className: string;
  fields: Record<string, ParseSchemaField>;
}

/** 組み込みクラスのクラス名とシート名。 */
const BUILT_IN_CLASSES = [
  { className: "_User", sheetName: "_Users" },
  { className: "_Role", sheetName: "_Groups" },
] as const;

/** 全クラスに共通のフィールド。 */
const BASE_FIELDS = {
  objectId: { type: "String" },
  createdAt: { type: "Date" },
  updatedAt: { type: "Date" },
  ACL: { type: "ACL" },
} as const satisfies Record<string, ParseSchemaField>;

/** シートに対応するクラス名を返す。クラスとして公開しないシートなら undefined。 */
function classNameOf(sheetName: string): string | undefined {
  const builtIn = BUILT_IN_CLASSES.find((c) => c.sheetName === sheetName);
  if (builtIn) return builtIn.className;
  return isValidSheetName(sheetName) ? sheetName : undefined;
}

/** クラスに対応するシート名を返す。使えない名前なら 103。 */
function sheetNameOf(className: string): string {
  const builtIn = BUILT_IN_CLASSES.find((c) => c.className === className);
  if (builtIn) return builtIn.sheetName;
  if (!isValidSheetName(className)) throw invalidClassName();
  return className;
}

function toField(metadata: ColumnMetadata): ParseSchemaField {
  const { type, required, default: defaultValue } = metadata;
  return {
    ...(type && { type: PARSE_TYPES[type] }),
    ...(required && { required }),
    // `null` は「値が無い」の意味なので、既定値として扱わない（設計 §2.1.1）
    ...(defaultValue != null && { defaultValue }),
  };
}

/** 見出しから Parse 形式のスキーマを作る。`_` 始まりのカラムは含めない。 */
export function toParseSchema(
  className: string,
  { metadata }: Pick<SheetHeader, "metadata">,
): ParseSchema {
  const { groups, ...rest } = metadata;
  // `/roles` の応答と同じく、子グループの `groups` は `roles` と呼ぶ（設計 §4.2）
  const exposed =
    className === "_Role" && groups ? { ...rest, roles: groups } : metadata;
  const columns = Object.entries(exposed)
    .filter(([name]) => !isReservedColumn(name) && name !== "ACL")
    .map(([name, column]) => [name, toField(column)] as const);
  return {
    className,
    fields: { ...BASE_FIELDS, ...Object.fromEntries(columns) },
  };
}

type SchemaClient = Pick<SheetsClient, "getSpreadsheetMeta" | "batchGetValues">;

/** セルを持つシートの名前を、並び順に返す。グラフだけのシートは含めない。 */
async function listSheetNames(client: SchemaClient): Promise<string[]> {
  const { sheets } = await client.getSpreadsheetMeta();
  return sheets
    .filter(({ columnCount }) => columnCount > 0)
    .map(({ title }) => title);
}

/**
 * 全クラスのスキーマを、シートの並び順に返す。
 * 1 シートでもメタデータに不備があれば、部分的な結果を返さず MetadataError にする。
 */
export async function listSchemas(
  client: SchemaClient,
): Promise<ParseSchema[]> {
  const classes = (await listSheetNames(client)).flatMap((sheetName) => {
    const className = classNameOf(sheetName);
    return className === undefined ? [] : [{ className, sheetName }];
  });
  const headers = await readHeaders(
    client,
    classes.map(({ sheetName }) => sheetName),
  );
  return headers.map((header, i) =>
    toParseSchema(classes[i]?.className ?? header.sheetName, header),
  );
}

/**
 * クラスのスキーマを返す。使えないクラス名なら 103、シートが無ければ 101。
 * クラス名は大文字小文字を区別する。
 */
export async function getSchema(
  client: SchemaClient,
  className: string,
): Promise<ParseSchema> {
  const sheetName = sheetNameOf(className);
  // Google はシート名の大文字小文字を区別しないため、読めるかどうかでは判定できない
  if (!(await listSheetNames(client)).includes(sheetName)) {
    throw objectNotFound(`Class ${className} does not exist.`);
  }
  const [header] = await readHeaders(client, [sheetName]);
  return toParseSchema(className, header ?? { metadata: {} });
}
