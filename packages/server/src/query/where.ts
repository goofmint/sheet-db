import { isReservedName } from "@sheetdb/shared";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { cacheRows } from "../db/schema.ts";
import { invalidQuery } from "../errors/index.ts";
import {
  encodeCell,
  geoPointSchema,
  type ParseGeoPoint,
} from "../sheets/values.ts";
import {
  angularDistance,
  boxSchema,
  centerSphereSchema,
  circleArea,
  distanceSchema,
  EARTH_RADIUS_KM,
  EARTH_RADIUS_MILES,
  type GeoArea,
  isInside,
  polygonSchema,
} from "./geo.ts";
import { toRegExp } from "./regex.ts";

/**
 * Parse の `where` を `cache_rows` に対する SQL の条件に変換する（設計 §4.3）。
 *
 * 1. `where` を検証し、条件の木（`Condition`）にする。
 * 2. 木から SQL を作る。
 * 3. D1 で評価できない `$regex` や距離の条件があれば、同じ木を JavaScript で評価する関数も返す。
 */

/** `postFilter` に渡す行。`cacheRows` を select した行をそのまま渡せる。 */
export type QueryRow = Pick<
  typeof cacheRows.$inferSelect,
  "objectId" | "createdAt" | "updatedAt" | "data"
>;

export interface CompiledWhere {
  /**
   * WHERE 句に置く条件。値はすべてバインドされる。`and()` などでそのまま結合できる。
   * `postFilter` があるときは、一致しうる行をすべて含む絞り込みになる。
   */
  sql: SQL;
  /**
   * `$regex` / `$nearSphere` / `$geoWithin` を含むときだけ返す、条件全体の最終判定。
   * SQL の結果に必ず適用し、`skip` / `limit` / `count` はその後に処理する。
   */
  postFilter?: (row: QueryRow) => boolean;
  /**
   * `$nearSphere` を含むときだけ返す並び順。`order` の指定が無いときに使う。
   * `postFilter` の後、`skip` / `limit` の前に `sortByDistance()` で適用する。
   */
  distanceSort?: DistanceSort;
}

export interface DistanceSort {
  field: DataField;
  center: ParseGeoPoint;
}

export interface CompileWhereOptions {
  /** `data` を持つ列の名前。既定は `cache_rows.data`。 */
  dataColumn?: string;
}

/**
 * 1 つの `where` に書ける条件（演算子と論理演算子の合計）の上限。
 * D1 の式の深さの上限（100）に、ACL などを加えても収まる値にする。
 */
const MAX_CONDITIONS = 50;
/** `where` がバインドする値の上限。D1 の 1 文あたりの上限は 100。 */
const MAX_BOUND_PARAMS = 80;

const COMPARISONS = { $lt: "<", $lte: "<=", $gt: ">", $gte: ">=" } as const;
type Comparison = keyof typeof COMPARISONS;

/** Parse にはあるが SheetDB では対応しない演算子と、102 で返すメッセージ。 */
export const UNSUPPORTED_WHERE_OPERATORS = {
  $relatedTo:
    "$relatedTo is not supported (Relation is planned for a later phase).",
  $text:
    "$text is not supported (full-text search is planned for a later phase).",
  $containedBy: "$containedBy is not supported.",
  $geoIntersects:
    "$geoIntersects is not supported (there is no Polygon column type).",
  $eq: "$eq is not supported (specify the value directly instead).",
} as const;

/** `data` ではなく専用の列を持つフィールド。どの列も NOT NULL。 */
export const REAL_COLUMNS = {
  objectId: cacheRows.objectId,
  createdAt: cacheRows.createdAt,
  updatedAt: cacheRows.updatedAt,
} as const;
type RealField = keyof typeof REAL_COLUMNS;

export type Field =
  | { name: string; column: RealField }
  | { name: string; column?: undefined; path: string[] };
/** `data` の中の値を指すフィールド。 */
export type DataField = Extract<Field, { path: string[] }>;

/** 条件に書ける値。日時は UTC に正規化した ISO 文字列で持つ。 */
type Operand =
  | { kind: "null" }
  | { kind: "boolean"; value: boolean }
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "date"; value: string }
  | { kind: "pointer"; className: string; objectId: string };
type OrderedOperand = Extract<Operand, { kind: "number" | "string" | "date" }>;

type Condition =
  | { kind: "and" | "or"; children: Condition[] }
  | { kind: "not"; child: Condition }
  | { kind: "exists"; field: Field }
  | { kind: "in"; field: Field; operands: Operand[] }
  | {
      kind: "compare";
      field: Field;
      operator: Comparison;
      operand: OrderedOperand;
    }
  | { kind: "geo"; field: DataField; area: GeoArea }
  | { kind: "regex"; field: Field; regex: RegExp };

export function compileWhere(
  where: unknown,
  { dataColumn }: CompileWhereOptions = {},
): CompiledWhere {
  const parser = new WhereParser();
  const condition = parser.parse(where);
  const data =
    dataColumn === undefined
      ? sql`${cacheRows.data}`
      : sql`${sql.identifier(dataColumn)}`;
  const compiled = new SqlCompiler(data).compile(condition, true);
  const { distanceSort } = parser;
  return {
    sql: compiled,
    ...(parser.needsPostFilter && {
      postFilter: (row) => matches(condition, row),
    }),
    ...(distanceSort && { distanceSort }),
  };
}

// --- 検証 ---

export const objectSchema = z.custom<Record<string, unknown>>(
  // z.record は `__proto__` というキーを黙って捨て、条件が消えてしまうため使わない
  (value) =>
    typeof value === "object" && value !== null && !Array.isArray(value),
);

const isoSchema = z.string().transform((iso, context) => {
  try {
    return String(encodeCell({ __type: "Date", iso }, "date"));
  } catch {
    context.addIssue({ code: "custom", message: "invalid date" });
    return z.NEVER;
  }
});

const operandSchema: z.ZodType<Operand> = z.union([
  z.null().transform(() => ({ kind: "null" as const })),
  z.boolean().transform((value) => ({ kind: "boolean" as const, value })),
  z.number().transform((value) => ({ kind: "number" as const, value })),
  z.string().transform((value) => ({ kind: "string" as const, value })),
  z
    .object({ __type: z.literal("Date"), iso: isoSchema })
    .transform(({ iso }) => ({ kind: "date" as const, value: iso })),
  z
    .object({
      __type: z.literal("Pointer"),
      className: z.string().min(1),
      objectId: z.string().min(1),
    })
    .transform(({ className, objectId }) => ({
      kind: "pointer" as const,
      className,
      objectId,
    })),
]);

/**
 * パスの 1 区切り。手作業で作られた日本語などのカラム名も使えるようにし、
 * JSON パスの引用を壊す文字だけを拒否する。
 */
// eslint-disable-next-line no-control-regex
const segmentSchema = z.string().regex(/^[^"\\\u0000-\u001f]+$/);

/** `$nearSphere` と同じ階層に書く距離の上限と、ラジアンに直すときに割る値。 */
const MAX_DISTANCES = {
  $maxDistance: 1,
  $maxDistanceInRadians: 1,
  $maxDistanceInMiles: EARTH_RADIUS_MILES,
  $maxDistanceInKilometers: EARTH_RADIUS_KM,
} as const;
const isMaxDistance = (key: string): key is keyof typeof MAX_DISTANCES =>
  Object.hasOwn(MAX_DISTANCES, key);

class WhereParser {
  /** SQL だけでは正しく絞り込めない条件があるか。 */
  needsPostFilter = false;
  distanceSort: DistanceSort | undefined;
  #count = 0;

  /** `required` は、この条件が必ず成り立つ位置（`$or` / `$nor` の外）にあるか。 */
  parse(input: unknown, required = true): Condition {
    const where = objectSchema.safeParse(input);
    if (!where.success) throw invalidQuery("where must be an object.");
    return {
      kind: "and",
      children: Object.entries(where.data).flatMap(([key, value]) =>
        key.startsWith("$")
          ? [this.#logical(key, value, required)]
          : this.#field(parseField(key), value, required),
      ),
    };
  }

  #logical(operator: string, input: unknown, required: boolean): Condition {
    if (operator !== "$or" && operator !== "$and" && operator !== "$nor") {
      throw unsupported(operator);
    }
    this.#countUp();
    const list = z.array(z.unknown()).min(1).safeParse(input);
    if (!list.success) {
      // 配列の中には正しい演算子が入るため、配列でないときだけ調べる
      if (!Array.isArray(input)) rejectOperators(input);
      throw invalidQuery(`${operator} must be a non-empty array.`);
    }
    const children = list.data.map((child) => {
      this.#countUp();
      return this.parse(child, required && operator === "$and");
    });
    return operator === "$nor"
      ? { kind: "not", child: { kind: "or", children } }
      : { kind: operator === "$or" ? "or" : "and", children };
  }

  #field(field: Field, input: unknown, required: boolean): Condition[] {
    const object = objectSchema.safeParse(input);
    const keys = object.success ? Object.keys(object.data) : [];
    if (!object.success || !keys.some((key) => key.startsWith("$"))) {
      this.#countUp();
      return [equals(field, parseOperand(field, input))];
    }
    const operators = object.data;
    if (Object.hasOwn(operators, "$options") && !keys.includes("$regex")) {
      throw invalidQuery(`$options requires $regex: ${field.name}`);
    }
    const maxDistances = keys.filter(isMaxDistance);
    const [maxDistance] = maxDistances;
    if (maxDistance !== undefined && !keys.includes("$nearSphere")) {
      throw invalidQuery(`${maxDistance} requires $nearSphere: ${field.name}`);
    }
    if (maxDistances.length > 1) {
      throw invalidQuery(
        `Only one maximum distance can be specified: ${field.name}`,
      );
    }
    return Object.entries(operators)
      .filter(([operator]) => operator !== "$options")
      .filter(([operator]) => !isMaxDistance(operator))
      .flatMap(([operator, value]) => {
        this.#countUp();
        switch (operator) {
          case "$regex":
            return [this.#regex(field, value, operators.$options)];
          case "$nearSphere":
            if (!required) {
              throw invalidQuery(
                `$nearSphere cannot be used inside $or or $nor: ${field.name}`,
              );
            }
            return [
              this.#nearSphere(
                field,
                value,
                maxDistance && {
                  operator: maxDistance,
                  value: operators[maxDistance],
                },
              ),
            ];
          default:
            return this.#operator(field, operator, value);
        }
      });
  }

  #operator(field: Field, operator: string, value: unknown): Condition[] {
    switch (operator) {
      case "$lt":
      case "$lte":
      case "$gt":
      case "$gte": {
        const operand = parseOperand(field, value, operator);
        if (
          operand.kind !== "number" &&
          operand.kind !== "string" &&
          operand.kind !== "date"
        ) {
          throw invalidValue(field, operator);
        }
        return [{ kind: "compare", field, operator, operand }];
      }
      case "$ne":
        return [not(equals(field, parseOperand(field, value, operator)))];
      case "$in":
      case "$nin": {
        const operands = parseOperands(field, value, operator);
        const condition: Condition = { kind: "in", field, operands };
        return [operator === "$in" ? condition : not(condition)];
      }
      case "$all": {
        const operands = parseOperands(field, value, operator);
        // MongoDB と同じく、空の $all は何にも一致しない
        if (operands.length === 0) return [{ kind: "in", field, operands }];
        return operands.map((operand) => {
          this.#countUp();
          return equals(field, operand);
        });
      }
      case "$exists": {
        rejectOperators(value);
        const exists = z.boolean().safeParse(value);
        if (!exists.success) throw invalidValue(field, operator);
        const condition: Condition = { kind: "exists", field };
        return [exists.data ? condition : not(condition)];
      }
      case "$within":
        return [parseGeo(field, operator, value, { $box: boxSchema })];
      case "$geoWithin":
        this.needsPostFilter = true;
        return [
          parseGeo(field, operator, value, {
            $polygon: polygonSchema,
            $centerSphere: centerSphereSchema,
          }),
        ];
      default:
        throw unsupported(operator);
    }
  }

  #regex(field: Field, pattern: unknown, options: unknown): Condition {
    rejectOperators([pattern, options]);
    const parsed = z
      .tuple([z.string(), z.string().optional()])
      .safeParse([pattern, options]);
    if (!parsed.success) throw invalidValue(field, "$regex");
    this.needsPostFilter = true;
    try {
      return { kind: "regex", field, regex: toRegExp(...parsed.data) };
    } catch {
      // SyntaxError のメッセージは入力の内容を含むため使わない
      throw invalidValue(field, "$regex");
    }
  }

  #nearSphere(
    field: Field,
    input: unknown,
    max: { operator: keyof typeof MAX_DISTANCES; value: unknown } | undefined,
  ): Condition {
    rejectOperators([input, max?.value]);
    const center = geoPointSchema.safeParse(input);
    if (!center.success || field.column !== undefined) {
      throw invalidValue(field, "$nearSphere");
    }
    let radius = Infinity;
    if (max) {
      const distance = distanceSchema.safeParse(max.value);
      if (!distance.success) throw invalidValue(field, max.operator);
      radius = distance.data / MAX_DISTANCES[max.operator];
    }
    // 並び順が 1 つに決まらなくなるため
    if (this.distanceSort) {
      throw invalidQuery("$nearSphere can be used only once.");
    }
    this.distanceSort = { field, center: center.data };
    this.needsPostFilter = true;
    return { kind: "geo", field, area: circleArea(center.data, radius) };
  }

  #countUp(): void {
    this.#count += 1;
    if (this.#count > MAX_CONDITIONS) throw tooComplex();
  }
}

export function parseField(name: string): Field {
  if (Object.hasOwn(REAL_COLUMNS, name)) {
    return { name, column: name as RealField };
  }
  const path = z.array(segmentSchema).safeParse(name.split("."));
  // `_password_hash` などを条件にすると、一致の有無から値を推測できてしまう
  if (!path.success || isReservedName(name)) {
    throw invalidQuery(`Invalid field name: ${name}`);
  }
  return { name, path: path.data };
}

export function parseOperand(
  field: Field,
  input: unknown,
  operator = "=",
): Operand {
  rejectOperators(input);
  const parsed = operandSchema.safeParse(input);
  if (!parsed.success) throw invalidValue(field, operator);
  const operand = parsed.data;
  if (field.column === undefined || operand.kind === "null") return operand;
  if (field.column === "objectId") {
    if (operand.kind === "string") return operand;
  } else if (operand.kind === "date" || operand.kind === "string") {
    const iso = isoSchema.safeParse(operand.value);
    if (iso.success) return { kind: "string", value: iso.data };
  }
  throw invalidValue(field, operator);
}

function parseOperands(
  field: Field,
  input: unknown,
  operator: string,
): Operand[] {
  const list = z.array(z.unknown()).safeParse(input);
  if (!list.success) {
    rejectOperators(input);
    throw invalidQuery(`${operator} must be an array: ${field.name}`);
  }
  return list.data.map((value) => parseOperand(field, value, operator));
}

/** `{ $box: … }` のように、図形を 1 つだけ持つ値を検証する。 */
function parseGeo(
  field: Field,
  operator: string,
  input: unknown,
  shapes: Record<string, z.ZodType<GeoArea>>,
): Condition {
  const object = objectSchema.safeParse(input);
  if (!object.success) {
    rejectOperators(input);
    throw invalidValue(field, operator);
  }
  const entries = Object.entries(object.data);
  for (const [key, value] of entries) {
    // 図形の名前のほかは、演算子を許さない
    rejectOperators(Object.hasOwn(shapes, key) ? value : { [key]: value });
  }
  const [entry] = entries;
  const area =
    entry && Object.hasOwn(shapes, entry[0])
      ? shapes[entry[0]]?.safeParse(entry[1])
      : undefined;
  if (!area?.success || entries.length > 1 || field.column !== undefined) {
    throw invalidValue(field, operator);
  }
  return { kind: "geo", field, area: area.data };
}

/**
 * 値の中にある `$` 始まりのキーを拒否する。`Pointer` などに紛れた演算子を黙って無視しないため。
 * 深い入れ子でもスタックを使い切らないよう、再帰は使わない。
 */
function rejectOperators(input: unknown): void {
  const pending = [input];
  for (const value of pending) {
    if (typeof value !== "object" || value === null) continue;
    for (const [key, child] of Object.entries(value)) {
      if (key.startsWith("$")) throw unsupported(key);
      pending.push(child);
    }
  }
}

const equals = (field: Field, operand: Operand): Condition => ({
  kind: "in",
  field,
  operands: [operand],
});
const not = (child: Condition): Condition => ({ kind: "not", child });

const unsupported = (operator: string) =>
  invalidQuery(
    Object.hasOwn(UNSUPPORTED_WHERE_OPERATORS, operator)
      ? UNSUPPORTED_WHERE_OPERATORS[
          operator as keyof typeof UNSUPPORTED_WHERE_OPERATORS
        ]
      : `Unsupported query operator: ${operator}`,
  );
const invalidValue = (field: Field, operator: string) =>
  invalidQuery(
    operator === "="
      ? `Invalid value for ${field.name}`
      : `Invalid value for ${operator}: ${field.name}`,
  );
const tooComplex = () => invalidQuery("where has too many conditions.");

// --- SQL ---

const TRUE = sql.raw("1");
const FALSE = sql.raw("0");

/**
 * どの条件も NULL にならない（0 か 1 になる）ように組み立てる。
 * NULL になると、NOT を付けても一致しなくなるため。
 */
class SqlCompiler {
  readonly #data: SQL;
  #params = 0;

  constructor(data: SQL) {
    this.#data = data;
  }

  /**
   * `$regex` や円・多角形は SQL で評価できないため、一致する行を取りこぼさない側に倒す。
   * `positive` は、この条件が真のとき全体が真に近づくかどうか。NOT を通るたびに反転する。
   */
  compile(condition: Condition, positive: boolean): SQL {
    switch (condition.kind) {
      case "and":
      case "or": {
        const children = condition.children.map((child) =>
          this.compile(child, positive),
        );
        const [first] = children;
        if (first === undefined) return TRUE;
        return children.length === 1
          ? first
          : join(children, condition.kind === "and" ? " AND " : " OR ");
      }
      case "not":
        return sql`NOT (${this.compile(condition.child, !positive)})`;
      case "exists":
        return condition.field.column === undefined
          ? sql`json_type(${this.#data}, ${jsonPath(condition.field.path)}) IS NOT NULL`
          : TRUE;
      case "in":
        return this.#in(condition.field, condition.operands);
      case "compare":
        return this.#compare(condition);
      case "geo":
        // 円と多角形は囲む範囲で近似するため、否定すると一致する行を取りこぼす
        return positive || condition.area.kind === "box"
          ? this.#geo(condition)
          : FALSE;
      case "regex":
        if (!positive) return FALSE;
        return condition.field.column === undefined
          ? this.#someElement(condition.field.path, sql`e.type = 'text'`)
          : TRUE;
    }
  }

  #in(field: Field, operands: Operand[]): SQL {
    const strings = valuesOf(operands, "string");
    if (field.column !== undefined) {
      return strings.length === 0
        ? FALSE
        : this.#oneOf(sql`${REAL_COLUMNS[field.column]}`, strings);
    }

    const tests: SQL[] = [];
    if (operands.some(({ kind }) => kind === "null")) {
      tests.push(sql`e.type = 'null'`);
    }
    for (const value of new Set(valuesOf(operands, "boolean"))) {
      tests.push(value ? sql`e.type = 'true'` : sql`e.type = 'false'`);
    }
    const numbers = valuesOf(operands, "number");
    if (numbers.length > 0) {
      tests.push(
        sql`(e.type IN ('integer', 'real') AND ${this.#oneOf(sql`e.value`, numbers)})`,
      );
    }
    if (strings.length > 0) {
      tests.push(
        sql`(e.type = 'text' AND ${this.#oneOf(sql`e.value`, strings)})`,
      );
    }
    const dates = valuesOf(operands, "date");
    if (dates.length > 0) {
      tests.push(
        typedObject("Date", this.#oneOf(elementProperty("iso"), dates)),
      );
    }
    const pointers = operands.filter((o) => o.kind === "pointer");
    if (pointers.length > 0) {
      const list = this.#bind(
        JSON.stringify(pointers.map((p) => [p.className, p.objectId])),
      );
      tests.push(
        typedObject(
          "Pointer",
          sql`EXISTS (SELECT 1 FROM json_each(${list}) AS p WHERE json_extract(p.value, '$[0]') = ${elementProperty("className")} AND json_extract(p.value, '$[1]') = ${elementProperty("objectId")})`,
        ),
      );
    }
    return tests.length === 0
      ? FALSE
      : this.#someElement(field.path, join(tests, " OR "));
  }

  #compare({
    field,
    operator,
    operand,
  }: Extract<Condition, { kind: "compare" }>): SQL {
    const right = sql`${sql.raw(COMPARISONS[operator])} ${this.#bind(operand.value)}`;
    if (field.column !== undefined) {
      return sql`${REAL_COLUMNS[field.column]} ${right}`;
    }
    const tests = {
      number: sql`e.type IN ('integer', 'real') AND e.value ${right}`,
      string: sql`e.type = 'text' AND e.value ${right}`,
      date: typedObject("Date", sql`${elementProperty("iso")} ${right}`),
    };
    return this.#someElement(field.path, tests[operand.kind]);
  }

  #geo({ field, area }: Extract<Condition, { kind: "geo" }>): SQL {
    const { south, north, longitudes } = area.bounds;
    const between = (
      key: "latitude" | "longitude",
      [min, max]: [number, number],
    ) =>
      sql`${elementProperty(key)} BETWEEN ${this.#bind(min)} AND ${this.#bind(max)}`;
    const latitude = between("latitude", [south, north]);
    const ranges = longitudes.map((range) => between("longitude", range));
    return this.#someElement(
      field.path,
      typedObject(
        "GeoPoint",
        sql`${latitude} AND ${ranges.length === 1 ? ranges[0] : join(ranges, " OR ")}`,
      ),
    );
  }

  /**
   * フィールドの値のどれかが `test` を満たすか。配列なら各要素、それ以外は値そのものを `e` とする。
   * 値が無ければ JSON の null とみなす。
   */
  #someElement(path: string[], test: SQL): SQL {
    const target = sql`${this.#data}, ${jsonPath(path)}`;
    // `->` は json_extract と違い、真偽値と数値の区別を保つ
    return sql`EXISTS (SELECT 1 FROM json_each(CASE json_type(${target}) WHEN 'array' THEN json_extract(${target}) ELSE json_array(${this.#data} -> ${jsonPath(path)}) END) AS e WHERE ${test})`;
  }

  /** 個数にかかわらずバインド変数を 1 つしか使わないよう、複数の値は JSON 配列で渡す。 */
  #oneOf(target: SQL, values: readonly (string | number)[]): SQL {
    const [first] = values;
    return values.length === 1 && first !== undefined
      ? sql`${target} = ${this.#bind(first)}`
      : sql`${target} IN (SELECT value FROM json_each(${this.#bind(JSON.stringify(values))}))`;
  }

  #bind(value: string | number): SQL {
    this.#params += 1;
    if (this.#params > MAX_BOUND_PARAMS) throw tooComplex();
    return sql`${value}`;
  }
}

interface ValueByKind {
  boolean: boolean;
  number: number;
  string: string;
  date: string;
}

function valuesOf<K extends keyof ValueByKind>(
  operands: readonly Operand[],
  kind: K,
): ValueByKind[K][] {
  return operands.flatMap((operand) =>
    "value" in operand && operand.kind === kind
      ? [operand.value as ValueByKind[K]]
      : [],
  );
}

const join = (parts: SQL[], separator: string) =>
  sql`(${sql.join(parts, sql.raw(separator))})`;

/** `segmentSchema` で検証済みのパスを、SQL の文字列リテラルにする。 */
export const jsonPath = (path: readonly string[]) =>
  sql.raw(
    `'$${path.map((segment) => `."${segment.replaceAll("'", "''")}"`).join("")}'`,
  );

const elementProperty = (name: string) =>
  sql`json_extract(e.value, ${jsonPath([name])})`;

/** JSON でない値に json_extract を使うとエラーになるため、CASE で評価の順序を保証する。 */
const typedObject = (type: "Date" | "Pointer" | "GeoPoint", test: SQL) =>
  sql`CASE WHEN e.type = 'object' THEN ${elementProperty("__type")} = ${sql.raw(`'${type}'`)} AND ${test} ELSE 0 END`;

// --- JavaScript での評価（SQL と同じ結果になるようにする） ---

function matches(condition: Condition, row: QueryRow): boolean {
  switch (condition.kind) {
    case "and":
      return condition.children.every((child) => matches(child, row));
    case "or":
      return condition.children.some((child) => matches(child, row));
    case "not":
      return !matches(condition.child, row);
    case "exists":
      return valueAt(row, condition.field) !== undefined;
    case "in":
      return elementsAt(row, condition.field).some((element) =>
        condition.operands.some((operand) => isEqual(element, operand)),
      );
    case "compare":
      return elementsAt(row, condition.field).some((element) =>
        isOrdered(element, condition.operator, condition.operand),
      );
    case "geo":
      return pointsAt(row, condition.field).some((point) =>
        isInside(point, condition.area),
      );
    case "regex":
      return elementsAt(row, condition.field).some(
        (element) =>
          typeof element === "string" && condition.regex.test(element),
      );
  }
}

export function valueAt(row: QueryRow, field: Field): unknown {
  if (field.column !== undefined) return row[field.column];
  let value: unknown = row.data;
  for (const segment of field.path) {
    const object = objectSchema.safeParse(value);
    if (!object.success || !Object.hasOwn(object.data, segment)) {
      return undefined;
    }
    value = object.data[segment];
  }
  return value;
}

function elementsAt(row: QueryRow, field: Field): unknown[] {
  const value = valueAt(row, field) ?? null;
  return Array.isArray(value) ? value : [value];
}

const pointsAt = (row: QueryRow, field: Field): ParseGeoPoint[] =>
  elementsAt(row, field).flatMap((element) => {
    const point = geoPointSchema.safeParse(element);
    return point.success ? [point.data] : [];
  });

/**
 * 近い順に並べた新しい配列を返す。同じ距離なら元の順序を保つ。
 * 配列のフィールドは最も近い要素で比べ、GeoPoint の無い行は末尾に置く。
 */
export function sortByDistance<Row extends QueryRow>(
  rows: readonly Row[],
  { field, center }: DistanceSort,
): Row[] {
  return rows
    .map((row) => ({
      row,
      distance: pointsAt(row, field).reduce(
        (nearest, point) => Math.min(nearest, angularDistance(center, point)),
        Number.MAX_VALUE,
      ),
    }))
    .sort((a, b) => a.distance - b.distance)
    .map(({ row }) => row);
}

function isEqual(element: unknown, operand: Operand): boolean {
  switch (operand.kind) {
    case "null":
      return element === null;
    case "date":
      return typedValue(element, "Date")?.iso === operand.value;
    case "pointer": {
      const pointer = typedValue(element, "Pointer");
      return (
        pointer?.className === operand.className &&
        pointer.objectId === operand.objectId
      );
    }
    default:
      return element === operand.value;
  }
}

function isOrdered(
  element: unknown,
  operator: Comparison,
  operand: OrderedOperand,
): boolean {
  const left =
    operand.kind === "date" ? typedValue(element, "Date")?.iso : element;
  let order: number;
  if (typeof left === "number" && typeof operand.value === "number") {
    order = left - operand.value;
  } else if (typeof left === "string" && typeof operand.value === "string") {
    order = compareText(left, operand.value);
  } else {
    return false;
  }
  switch (operator) {
    case "$lt":
      return order < 0;
    case "$lte":
      return order <= 0;
    case "$gt":
      return order > 0;
    case "$gte":
      return order >= 0;
  }
}

function typedValue(
  element: unknown,
  type: "Date" | "Pointer",
): Record<string, unknown> | undefined {
  const object = objectSchema.safeParse(element);
  return object.success && object.data.__type === type
    ? object.data
    : undefined;
}

/** SQLite（UTF-8 のバイト順）と同じく、コードポイント順で比べる。 */
function compareText(left: string, right: string): number {
  const a = Array.from(left, (char) => char.codePointAt(0) ?? 0);
  const b = Array.from(right, (char) => char.codePointAt(0) ?? 0);
  const index = a.findIndex((code, i) => code !== b[i]);
  if (index === -1) return a.length - b.length;
  return (a[index] ?? 0) - (b[index] ?? -1);
}
