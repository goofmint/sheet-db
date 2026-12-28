import type { SQL } from "drizzle-orm";
import { z } from "zod";
import {
  type CacheContext,
  type CacheRow,
  ensureSheetCache,
} from "../cache/index.ts";
import { invalidQuery } from "../errors/index.ts";
import { executeQuery } from "./execute.ts";
import type { OrderKey } from "./params.ts";
import {
  compileWhere,
  type Field,
  objectSchema,
  parseField,
  parseOperand,
  valueAt,
} from "./where.ts";

/** サブクエリの入れ子の上限。サブクエリの `where` に書いたサブクエリが 2 段目になる。 */
const MAX_SUBQUERY_DEPTH = 2;
/** 1 つのクエリで実行するサブクエリの数の上限。D1 と Sheets API の呼び出し回数を抑える。 */
const MAX_SUBQUERIES = 10;
/**
 * 1 つの SQL になる `where` について調べる節の上限。深い入れ子でスタックを使い切らないために置く。
 * `compileWhere()` の条件数の上限（50）より大きくし、そこで通る `where` を拒否しない。
 */
const MAX_NODES = 100;

const LOGICAL_OPERATORS: ReadonlySet<string> = new Set(["$or", "$and", "$nor"]);

/** サブクエリの演算子と、展開後の演算子。 */
const SUBQUERY_OPERATORS = {
  $inQuery: "$in",
  $notInQuery: "$nin",
  $select: "$in",
  $dontSelect: "$nin",
} as const;
type SubqueryOperator = keyof typeof SUBQUERY_OPERATORS;

const isSubqueryOperator = (key: string): key is SubqueryOperator =>
  Object.hasOwn(SUBQUERY_OPERATORS, key);

/** `limit` や `order` など、ほかのキーは Parse Server と同じく無視する。 */
const inQuerySchema = z.object({
  className: z.string().min(1),
  where: objectSchema,
});
const selectSchema = z.object({
  query: inQuerySchema.extend({ where: objectSchema.default({}) }),
  key: z.string().min(1),
});

export interface SubqueryContext {
  cacheCtx: CacheContext;
  /** クラス名に対応するシート名を返す。使えない名前なら例外（103）を投げる。 */
  sheetNameOf: (className: string) => string;
  /**
   * サブクエリの対象クラスで読み取れる行に絞る ACL の条件。
   * undefined は絞らない（マスターキー）ことを表す。匿名でも必ず条件を返すこと。
   */
  aclSqlFor: (className: string) => SQL | undefined;
  /** 設定 `query_limit_max`。サブクエリに一致する行がこれを超えたら 102 とする。 */
  limitMax: number;
}

/**
 * `where` の中のサブクエリを先に実行し、`$in` / `$nin` に置き換える（設計 §4.3）。
 * 戻り値を `compileWhere()` に渡す。入力は変更しない。
 * サブクエリ以外の誤りは検証せず、そのまま `compileWhere()` に任せる。
 */
export async function rewriteSubqueries(
  where: unknown,
  ctx: SubqueryContext,
): Promise<unknown> {
  return new SubqueryRewriter(ctx).rewrite(where, 0);
}

/** `_Users` のうち、マスターキー以外の検索では使えないフィールド。本人以外への応答にも含めない。 */
const UNSEARCHABLE_USER_FIELDS: ReadonlySet<string> = new Set([
  "email",
  "authData",
]);

function assertSearchableUserField(name: string): void {
  if (UNSEARCHABLE_USER_FIELDS.has(name.split(".")[0] ?? "")) {
    throw invalidQuery(`Invalid field name: ${name}`);
  }
}

/**
 * `_Users` を検索する `where` に、`email` か `authData` があれば 102 とする。マスターキー以外の検索で使う。
 * どちらも本人以外には返さない値で、一致の有無から推測できてしまうため。
 */
export function assertSearchableUserWhere(where: unknown): void {
  const pending = [where];
  for (const node of pending) {
    const object = objectSchema.safeParse(node);
    if (!object.success) continue;
    for (const [key, value] of Object.entries(object.data)) {
      if (!key.startsWith("$")) assertSearchableUserField(key);
      else if (Array.isArray(value)) {
        for (const child of value) pending.push(child);
      }
    }
  }
}

/** `assertSearchableUserWhere()` の `order` 版。並び順からも値を推測できるため。 */
export function assertSearchableUserOrder(order: readonly OrderKey[]): void {
  for (const { field } of order) assertSearchableUserField(field.name);
}

/** 1 つの SQL になる `where` の範囲。 */
interface Scope {
  /** この `where` を囲むサブクエリの数。 */
  depth: number;
  nodes: number;
}

class SubqueryRewriter {
  readonly #ctx: SubqueryContext;
  #subqueries = 0;

  constructor(ctx: SubqueryContext) {
    this.#ctx = ctx;
  }

  /** `depth` は、この `where` を囲むサブクエリの数。 */
  rewrite(where: unknown, depth: number): Promise<unknown> {
    return this.#where(where, { depth, nodes: 0 });
  }

  async #where(input: unknown, scope: Scope): Promise<unknown> {
    scope.nodes += 1;
    if (scope.nodes > MAX_NODES) {
      throw invalidQuery("where has too many conditions.");
    }
    const where = objectSchema.safeParse(input);
    if (!where.success) return input;

    const entries: [string, unknown][] = [];
    for (const [key, value] of Object.entries(where.data)) {
      entries.push([
        key,
        key.startsWith("$")
          ? await this.#logical(key, value, scope)
          : await this.#field(key, value, scope.depth),
      ]);
    }
    // 代入と違い、`__proto__` というキーの条件も失われない
    return Object.fromEntries(entries);
  }

  async #logical(
    operator: string,
    input: unknown,
    scope: Scope,
  ): Promise<unknown> {
    if (!LOGICAL_OPERATORS.has(operator) || !Array.isArray(input)) return input;
    const children: unknown[] = [];
    for (const child of input) children.push(await this.#where(child, scope));
    return children;
  }

  async #field(name: string, input: unknown, depth: number): Promise<unknown> {
    const operators = objectSchema.safeParse(input);
    if (
      !operators.success ||
      !Object.keys(operators.data).some(isSubqueryOperator)
    ) {
      return input;
    }
    const field = parseField(name);
    const rewritten = new Map<string, unknown>();
    /** 同じ演算子に展開される値は、Parse Server と同じく 1 つの一覧にまとめる。 */
    const append = (operator: string, values: readonly unknown[]) => {
      const existing = rewritten.get(operator);
      rewritten.set(
        operator,
        Array.isArray(existing)
          ? [...(existing as unknown[]), ...values]
          : values,
      );
    };
    for (const [operator, value] of Object.entries(operators.data)) {
      if (isSubqueryOperator(operator)) {
        append(
          SUBQUERY_OPERATORS[operator],
          await this.#candidates(field, operator, value, depth + 1),
        );
      } else if (operator === "$in" || operator === "$nin") {
        if (!Array.isArray(value)) {
          throw invalidQuery(`${operator} must be an array: ${name}`);
        }
        append(operator, value);
      } else {
        rewritten.set(operator, value);
      }
    }
    return Object.fromEntries(rewritten);
  }

  /** サブクエリを実行し、`field` と比べる値の一覧を返す。 */
  async #candidates(
    field: Field,
    operator: SubqueryOperator,
    input: unknown,
    depth: number,
  ): Promise<unknown[]> {
    if (operator === "$inQuery" || operator === "$notInQuery") {
      const parsed = inQuerySchema.safeParse(input);
      // 専用の列に Pointer は入らない
      if (!parsed.success || field.column !== undefined) {
        throw invalidQuery(`Invalid value for ${operator}: ${field.name}`);
      }
      const { className, where } = parsed.data;
      const rows = await this.#run(operator, className, where, depth);
      return rows.map(({ objectId }) => ({
        __type: "Pointer",
        className,
        objectId,
      }));
    }

    const parsed = selectSchema.safeParse(input);
    if (!parsed.success) {
      throw invalidQuery(`Invalid value for ${operator}: ${field.name}`);
    }
    const { query, key } = parsed.data;
    const selected = parseField(key);
    const rows = await this.#run(
      operator,
      query.className,
      query.where,
      depth,
      key,
    );
    const values = new Map<string, unknown>();
    for (const row of rows) {
      const value = selectedValue(row, selected);
      if (isComparable(field, value)) values.set(JSON.stringify(value), value);
    }
    return [...values.values()];
  }

  async #run(
    operator: SubqueryOperator,
    className: string,
    where: unknown,
    depth: number,
    key?: string,
  ): Promise<CacheRow[]> {
    if (depth > MAX_SUBQUERY_DEPTH) {
      throw invalidQuery(`${operator} is nested too deeply.`);
    }
    this.#subqueries += 1;
    if (this.#subqueries > MAX_SUBQUERIES) {
      throw invalidQuery("where has too many subqueries.");
    }

    const { cacheCtx, sheetNameOf, aclSqlFor, limitMax } = this.#ctx;
    const sheetName = sheetNameOf(className);
    const aclSql = aclSqlFor(className);
    if (sheetName === "_Users" && aclSql !== undefined) {
      assertSearchableUserWhere(where);
      if (key !== undefined) assertSearchableUserField(key);
    }
    const compiled = compileWhere(await this.rewrite(where, depth));
    if (!(await ensureSheetCache(cacheCtx, sheetName))) return [];

    // 切り詰めると `$nin` が誤った行を返すため、1 行多く読んで超過を検出する
    const { results } = await executeQuery(
      cacheCtx.db,
      sheetName,
      { order: [], limit: limitMax + 1, skip: 0, count: false },
      { aclSql, compiled },
    );
    if (results.length > limitMax) {
      throw invalidQuery(`${operator} matches too many objects.`);
    }
    return results;
  }
}

/** 日時の専用列は、`Date` 型のカラムとも比べられるように `Date` にする。 */
function selectedValue(row: CacheRow, field: Field): unknown {
  const value = valueAt(row, field);
  return field.column === "createdAt" || field.column === "updatedAt"
    ? { __type: "Date", iso: value }
    : value;
}

/**
 * `field` と比べられる値か。比べられない値はどの行とも一致しないため、候補から除いてよい。
 * 値なしと null も除く。含めると `$nin` が、値の無い行をすべて除いてしまう。
 */
function isComparable(field: Field, value: unknown): boolean {
  if (value === undefined || value === null) return false;
  try {
    parseOperand(field, value);
    return true;
  } catch {
    return false;
  }
}
