import { z } from "zod";
import { invalidQuery } from "../errors/index.ts";
import { type Field, parseField } from "./where.ts";

/** `limit` を省略したときの件数。 */
export const DEFAULT_QUERY_LIMIT = 100;
/** `order` に書けるフィールドの数の上限。D1 の SQL 文の長さなどの上限に収める。 */
const MAX_ORDER_KEYS = 10;

export interface OrderKey {
  field: Field;
  descending: boolean;
}

export interface QueryParams {
  /** JSON を解釈しただけの値。`compileWhere()` で検証する。省略時は `{}`。 */
  where: unknown;
  order: OrderKey[];
  /** 上限を適用した後の件数。 */
  limit: number;
  skip: number;
  /** 件数を返すか。 */
  count: boolean;
  /** `toParseObject()` にそのまま渡す。省略時は undefined（全フィールド）。 */
  keys?: string[] | undefined;
  /** `toParseObject()` にそのまま渡す。 */
  excludeKeys?: string[] | undefined;
  /** 展開するフィールドのパス。省略時は空。 */
  include: string[];
}

export interface ParseQueryParamsOptions {
  /** 設定 `query_limit_max`。 */
  limitMax: number;
}

// z.coerce.number() は空文字列や null を 0 にしてしまうため使わない
const integerSchema = z.union([
  z.int().nonnegative(),
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int()),
]);

const flagSchema = z.union([
  z.literal([1, "1", true, "true"]).transform(() => true),
  z.literal([0, "0", false, "false"]).transform(() => false),
]);

/** カンマ区切りの一覧。名前が 1 つも無ければ省略と同じ扱いにする。 */
const listSchema = z.string().transform((list) => {
  const names = list
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return names.length > 0 ? names : undefined;
});

const whereSchema = z.unknown().transform((where, context): unknown => {
  if (typeof where !== "string") return where;
  try {
    return JSON.parse(where) as unknown;
  } catch {
    context.addIssue({ code: "custom", message: "invalid JSON" });
    return z.NEVER;
  }
});

const paramsSchema = z.object({
  where: whereSchema.optional(),
  order: z.string().optional(),
  limit: integerSchema.optional(),
  skip: integerSchema.default(0),
  count: flagSchema.default(false),
  keys: listSchema.optional(),
  excludeKeys: listSchema.optional(),
  include: listSchema.optional(),
});

/**
 * クエリのパラメータを検証する（設計 §4.3）。不正なら 102。
 * `raw` には、文字列だけの GET のクエリ文字列も、JSON の本文も渡せる。
 */
export function parseQueryParams(
  raw: Readonly<Record<string, unknown>>,
  { limitMax }: ParseQueryParamsOptions,
): QueryParams {
  if (raw.distinct !== undefined) {
    throw invalidQuery("distinct is not supported.");
  }
  const parsed = paramsSchema.safeParse(raw);
  if (!parsed.success) {
    // 値を含めないよう、パラメータ名だけを伝える
    const name = String(parsed.error.issues[0]?.path[0]);
    throw invalidQuery(`Invalid value for query parameter: ${name}`);
  }
  const { where = {}, order, limit, include = [], ...rest } = parsed.data;
  if (limit === 0 && !rest.count) {
    throw invalidQuery("limit=0 requires count=1.");
  }
  return {
    ...rest,
    where,
    order: parseOrder(order),
    limit: Math.min(limit ?? DEFAULT_QUERY_LIMIT, limitMax),
    include,
  };
}

function parseOrder(order = ""): OrderKey[] {
  if (order.trim() === "") return [];
  const keys = order.split(",");
  if (keys.length > MAX_ORDER_KEYS) {
    throw invalidQuery("order has too many fields.");
  }
  return keys.map((key) => {
    const trimmed = key.trim();
    const descending = trimmed.startsWith("-");
    const name = descending ? trimmed.slice(1) : trimmed;
    if (name.startsWith("$")) {
      throw invalidQuery(`Invalid field name: ${name}`);
    }
    return { field: parseField(name), descending };
  });
}
