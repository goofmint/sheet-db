import { RESERVED_COLUMNS } from "@sheetdb/shared";
import { z } from "zod";
import {
  incorrectType,
  invalidKeyName,
  operationForbidden,
} from "../errors/index.ts";
import type { SheetRow } from "../sheets/index.ts";
import { decodeCell, encodeCell } from "../sheets/values.ts";
import { canonicalJson } from "../utils/canonical-json.ts";

/** 原子操作（設計 §4.4）。Parse の REST 形式のまま受け取る。 */
const operationSchema = z.discriminatedUnion("__op", [
  z.object({ __op: z.literal("Increment"), amount: z.number() }),
  z.object({ __op: z.literal("Add"), objects: z.array(z.unknown()) }),
  z.object({ __op: z.literal("AddUnique"), objects: z.array(z.unknown()) }),
  z.object({ __op: z.literal("Remove"), objects: z.array(z.unknown()) }),
  z.object({ __op: z.literal("Delete") }),
]);
type Operation = z.output<typeof operationSchema>;

const SUPPORTED = new Set<unknown>(
  operationSchema.options.map((option) => option.shape.__op.value),
);

/** Relation は第 2 フェーズで扱う。 */
const RELATION_OPERATIONS = new Set(["AddRelation", "RemoveRelation"]);

/** 値をサーバーが決めるか、専用の形式で受け取るフィールド。 */
const PROTECTED_FIELDS = ["ACL", ...RESERVED_COLUMNS];

/** 原子操作（未対応のものを含む）の形をしているか。 */
export function isOperation(value: unknown): value is { __op: unknown } {
  return (
    typeof value === "object" && value !== null && Object.hasOwn(value, "__op")
  );
}

/** 予約フィールドに原子操作を指定していれば 105。 */
export function assertOperationTargets(
  fields: Readonly<Record<string, unknown>>,
): void {
  const name = PROTECTED_FIELDS.find(
    (field) => Object.hasOwn(fields, field) && isOperation(fields[field]),
  );
  if (name !== undefined) {
    throw invalidKeyName(`${name} does not support atomic operations.`);
  }
}

/**
 * `changes` の原子操作を、最新の行に適用した後の値に置き換える。操作でない値はそのまま返す。
 * `Delete` は値が無いことを表す `null` にし、`columns` に無いカラムなら何もしない。
 * 未対応の操作は 119、操作の形式や対象の値の型が合わなければ 111。
 * 値や `objects` の内側にある操作は適用できないため、保存せずに 111 とする。
 */
export function resolveOperations(
  changes: Readonly<Record<string, unknown>>,
  columns: readonly string[],
  current?: Pick<SheetRow, "values" | "errors">,
): Record<string, unknown> {
  const resolved: [string, unknown][] = [];
  for (const [column, value] of Object.entries(changes)) {
    const operation = parseOperation(column, value);
    if (operation === undefined) {
      assertNoNestedOperation(column, value);
      resolved.push([column, value]);
    } else if (operation.__op === "Delete") {
      if (columns.includes(column)) resolved.push([column, null]);
    } else {
      // 復号できないセルを「値なし」とみなして上書きしない
      const error = current?.errors.find((issue) => issue.column === column);
      if (error) throw error;
      const values = current?.values ?? {};
      const before = Object.hasOwn(values, column) ? values[column] : undefined;
      resolved.push([column, apply(column, operation, before)]);
    }
  }
  return Object.fromEntries(resolved);
}

function parseOperation(column: string, value: unknown): Operation | undefined {
  if (!isOperation(value)) return undefined;
  if (typeof value.__op === "string" && !SUPPORTED.has(value.__op)) {
    throw operationForbidden(
      RELATION_OPERATIONS.has(value.__op)
        ? `${column}: Relation operations are not supported.`
        : `${column}: unsupported operation.`,
    );
  }
  const parsed = operationSchema.safeParse(value);
  if (!parsed.success) throw incorrectType(`${column}: invalid operation.`);
  if ("objects" in parsed.data) {
    assertNoNestedOperation(column, parsed.data.objects);
  }
  return parsed.data;
}

/** 入れ子の深さを検証する前に呼ぶため、再帰を使わずに調べる。 */
function assertNoNestedOperation(column: string, value: unknown): void {
  const pending = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null) continue;
    if (isOperation(current)) {
      throw incorrectType(`${column}: nested operations are not supported.`);
    }
    for (const child of Object.values(current)) pending.push(child);
  }
}

function apply(
  column: string,
  operation: Exclude<Operation, { __op: "Delete" }>,
  before: unknown,
): unknown {
  if (operation.__op === "Increment") {
    if (before === undefined) return operation.amount;
    if (typeof before !== "number") {
      throw incorrectType(`${column} must be a number to increment.`);
    }
    const sum = before + operation.amount;
    // `type` の無いカラムでは、有限でない値が `max` の違反（142）と判定されてしまう
    if (!Number.isFinite(sum)) {
      throw incorrectType(`${column}: result must be a finite number.`);
    }
    return sum;
  }

  if (before !== undefined && !Array.isArray(before)) {
    throw incorrectType(`${column} must be an array.`);
  }
  const items: unknown[] = before ?? [];
  // 保存済みの値と比較できるよう、日時などを保存形式に揃える
  const objects = decodeCell(
    encodeCell(operation.objects, "array"),
    "array",
  ) as unknown[];
  switch (operation.__op) {
    case "Add":
      return [...items, ...objects];
    case "AddUnique": {
      const seen = new Set(items.map(canonicalJson));
      const added = objects.filter((object) => {
        const key = canonicalJson(object);
        return !seen.has(key) && seen.add(key);
      });
      return [...items, ...added];
    }
    case "Remove": {
      const removed = new Set(objects.map(canonicalJson));
      return items.filter((item) => !removed.has(canonicalJson(item)));
    }
  }
}
