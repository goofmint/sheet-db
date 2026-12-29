import { PARSE_ERROR_CODES } from "@sheetdb/shared";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import {
  canRead,
  fromCacheRow,
  type Principal,
  splitAclColumns,
  toParseObject,
  userToParseObject,
} from "../acl/index.ts";
import {
  type CacheContext,
  ensureSheetCache,
  getCacheRowSizes,
  queryCacheRows,
} from "../cache/index.ts";
import { cacheRows } from "../db/schema.ts";
import { invalidQuery, ParseError } from "../errors/index.ts";

/** `include` の 1 つのパスでたどれる Pointer の段数の上限。 */
export const MAX_INCLUDE_DEPTH = 3;
/**
 * 1 回の呼び出しで読むシートの種類の上限。存在しないシートはキャッシュされず、
 * 参照されるたびに Sheets API を呼ぶため、行の内容によって呼び出しが増え続けるのを防ぐ。
 */
export const MAX_INCLUDE_SHEETS = 10;
/**
 * 1 回の呼び出しで展開して加える JSON の文字数の上限。同じ参照先も展開するたびに
 * 応答に含まれるため、Pointer の配列を重ねると、少ない行からでも応答が Workers の
 * メモリ（128 MB）を超えるのを防ぐ。
 */
export const MAX_INCLUDE_CHARS = 10_000_000;
/** 1 文で検索する objectId の数。D1 のバインド変数の上限（100 個）に収める。 */
const MAX_IDS_PER_QUERY = 90;

const USERS_SHEET = "_Users";

export interface IncludeContext {
  cacheCtx: CacheContext;
  /** 展開先の行の読み取り権限を評価する主体。 */
  principal: Principal;
  /** クラス名に対応するシート名を返す。使えない名前なら 103 を投げる。 */
  sheetNameOf: (className: string) => string;
}

type ParseObject = Record<string, unknown>;

/** 展開に使う参照先。 */
interface Target {
  /** 展開後の形（`__type` と `className` を含む）。 */
  object: ParseObject;
  /** JSON にしたときの文字数。 */
  chars: number;
}

/** 展開するフィールドの木。`a.b` は `a` の下に `b` を持つ。 */
type IncludeTree = Map<string, IncludeTree>;

const pointerSchema = z.object({
  __type: z.literal("Pointer"),
  className: z.string(),
  objectId: z.string(),
});
type Pointer = z.output<typeof pointerSchema>;

/** `include` のパスを検証する。不正なら 102。検索の前に確かめるときに使う。 */
export function assertInclude(include: readonly string[]): void {
  parseInclude(include);
}

/** 値が Pointer か、Pointer を含む配列であるフィールド。 */
interface PointerField {
  object: ParseObject;
  name: string;
  /** 展開したオブジェクトで、さらに展開するフィールド。 */
  children: IncludeTree;
}

function parseInclude(include: readonly string[]): IncludeTree {
  const root: IncludeTree = new Map();
  for (const path of include) {
    const names = path.split(".");
    if (names.includes("")) {
      throw invalidQuery("Invalid value for query parameter: include");
    }
    if (names.length > MAX_INCLUDE_DEPTH) {
      throw invalidQuery(
        `include supports up to ${String(MAX_INCLUDE_DEPTH)} levels.`,
      );
    }
    let node = root;
    for (const name of names) {
      const child = node.get(name) ?? (new Map() as IncludeTree);
      node.set(name, child);
      node = child;
    }
  }
  return root;
}

const asPointer = (value: unknown): Pointer | undefined =>
  pointerSchema.safeParse(value).data;

function pointersIn(value: unknown): Pointer[] {
  const values: unknown[] = Array.isArray(value) ? value : [value];
  return values.map(asPointer).filter((pointer) => pointer !== undefined);
}

function pointerFields(object: ParseObject, tree: IncludeTree): PointerField[] {
  return [...tree]
    .filter(
      ([name]) =>
        Object.hasOwn(object, name) && pointersIn(object[name]).length > 0,
    )
    .map(([name, children]) => ({ object, name, children }));
}

/** 件数と大きさの上限に収まるよう、`ids` の先頭から 1 回に読む分を取り出す。 */
function takeBatch(
  ids: string[],
  sizes: ReadonlyMap<string, number>,
  maxChars: number,
): string[] {
  const batch: string[] = [];
  let chars = 0;
  while (batch.length < MAX_IDS_PER_QUERY) {
    const id = ids[0];
    if (id === undefined) break;
    const size = sizes.get(id);
    // 存在しない行と、1 行だけで上限を超える行は読まない
    if (size !== undefined && size <= maxChars) {
      if (chars + size > maxChars) break;
      batch.push(id);
      chars += size;
    }
    ids.shift();
  }
  return batch;
}

/**
 * 行を読み、読み取れるものだけを展開後の形にして `targets` に加える。
 * 大きい行が多くてもメモリを使い切らないよう、先に行の大きさを調べ、
 * `maxChars` に収まる分ずつ読む。収まらない行は保持しない。残りの文字数を返す。
 */
async function loadTargets(
  { cacheCtx: { db }, principal }: IncludeContext,
  className: string,
  sheetName: string,
  objectIds: readonly string[],
  targets: Map<string, Target>,
  maxChars: number,
): Promise<number> {
  const sizes = await getCacheRowSizes(db, sheetName, objectIds);
  const pending = [...objectIds];
  let remaining = maxChars;
  for (;;) {
    const ids = takeBatch(pending, sizes, remaining);
    if (ids.length === 0) return remaining;
    const rows = await queryCacheRows(db, sheetName, {
      where: inArray(cacheRows.objectId, ids),
    });
    for (const row of rows) {
      const { objectId } = row;
      const values = fromCacheRow(row);
      if (!canRead(splitAclColumns(values).acl, principal)) continue;
      const fields =
        sheetName === USERS_SHEET
          ? userToParseObject(values, {
              forOwner:
                principal.isMaster || principal.userObjectId === objectId,
            })
          : toParseObject(values);
      const object = { ...fields, __type: "Object", className };
      const chars = JSON.stringify(object).length;
      if (chars > remaining) continue;
      remaining -= chars;
      targets.set(objectId, { object, chars });
    }
  }
}

/**
 * 参照先をクラスごとにまとめて読み、Pointer から参照先を引く関数を返す。
 * 読むシートを `sheets` に加え、上限を超えるシートは読まない。
 */
async function loadPointers(
  ctx: IncludeContext,
  pointers: readonly Pointer[],
  sheets: Set<string>,
  maxChars: number,
): Promise<(pointer: Pointer) => Target | undefined> {
  const idsByClass = new Map<string, Set<string>>();
  for (const { className, objectId } of pointers) {
    const ids = idsByClass.get(className) ?? new Set();
    idsByClass.set(className, ids.add(objectId));
  }
  const classes = await Promise.all(
    [...idsByClass].map(async ([className, ids]) => {
      const sheetName = sheetNameOrUndefined(ctx, className);
      if (
        sheetName === undefined ||
        (!sheets.has(sheetName) && sheets.size >= MAX_INCLUDE_SHEETS)
      ) {
        return undefined;
      }
      sheets.add(sheetName);
      const cached = await ensureSheetCache(ctx.cacheCtx, sheetName);
      return cached && { className, sheetName, ids: [...ids] };
    }),
  );

  const loaded = new Map<string, Map<string, Target>>();
  let remaining = maxChars;
  // 保持する量をクラスの間で分け合うため、行は順に読む
  for (const target of classes) {
    if (!target) continue;
    const { className, sheetName, ids } = target;
    const targets = new Map<string, Target>();
    loaded.set(className, targets);
    remaining = await loadTargets(
      ctx,
      className,
      sheetName,
      ids,
      targets,
      remaining,
    );
  }
  return ({ className, objectId }) => loaded.get(className)?.get(objectId);
}

/** シートに書かれたクラス名は使えないことがある。その参照だけを展開しない。 */
function sheetNameOrUndefined(
  { sheetNameOf }: IncludeContext,
  className: string,
): string | undefined {
  try {
    return sheetNameOf(className);
  } catch (error) {
    if (
      error instanceof ParseError &&
      error.code === PARSE_ERROR_CODES.InvalidClassName
    ) {
      return undefined;
    }
    throw error;
  }
}

/**
 * `include` で指定された Pointer を、参照先のオブジェクトに置き換える（設計 §4.3）。
 * `objects` は `toParseObject()` などで変換した後のもので、直接書き換える。
 *
 * 参照先が無いか読み取れないとき、シートの数か応答の大きさが上限を超えるときは Pointer のまま残す。
 * パスが不正なら 102。
 */
export async function includePointers(
  objects: ParseObject[],
  include: readonly string[],
  ctx: IncludeContext,
): Promise<void> {
  const tree = parseInclude(include);
  const sheets = new Set<string>();
  let remaining = MAX_INCLUDE_CHARS;
  let fields = objects.flatMap((object) => pointerFields(object, tree));

  // 1 段ごとにまとめて読む。段数はパスの深さで決まるため、循環する参照でも終わる
  while (fields.length > 0) {
    const find = await loadPointers(
      ctx,
      fields.flatMap(({ object, name }) => pointersIn(object[name])),
      sheets,
      remaining,
    );
    const next: PointerField[] = [];
    for (const { object, name, children } of fields) {
      const expand = (value: unknown): unknown => {
        const pointer = asPointer(value);
        const target = pointer && find(pointer);
        if (!target || target.chars > remaining) return value;
        remaining -= target.chars;
        // 同じ参照先でも、さらに展開するフィールドはパスごとに違うため複製する
        const expanded = { ...target.object };
        next.push(...pointerFields(expanded, children));
        return expanded;
      };
      const value = object[name];
      object[name] = Array.isArray(value) ? value.map(expand) : expand(value);
    }
    fields = next;
  }
}
