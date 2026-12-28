import { type CacheContext, createCacheReader } from "../cache/index.ts";
import type { ResolveGroups } from "./principal.ts";

const GROUPS_SHEET = "_Groups";

interface Group {
  name: string;
  /** メンバーの objectId。 */
  users: ReadonlySet<unknown>;
  /** 子グループの名前。 */
  children: readonly unknown[];
}

const toArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

/** `_Groups` の全行を読む。シートが無ければ空。名前の無い行は除く。 */
async function loadGroups(ctx: CacheContext): Promise<Group[]> {
  const sheet = await createCacheReader(ctx).getSheet(GROUPS_SHEET);
  return (sheet?.rows ?? []).flatMap(({ data: { name, users, groups } }) =>
    typeof name === "string" && name !== ""
      ? [{ name, users: new Set(toArray(users)), children: toArray(groups) }]
      : [],
  );
}

/**
 * ユーザーの所属グループを `_Groups` のキャッシュから解決する関数を作る（設計 §2.4）。
 *
 * 直接所属するグループに、それを子に持つ親グループを加える。親の親までは辿らない。
 * 読み込んだ `_Groups` を保持するため、リクエストごとに作る。
 */
export function createGroupResolver(ctx: CacheContext): ResolveGroups {
  let loading: Promise<Group[]> | undefined;

  return async (userObjectId) => {
    // 並行して呼ばれても 1 回で済むよう、Promise のまま保持する
    loading ??= loadGroups(ctx).catch((error: unknown) => {
      // 失敗は保持せず、次の呼び出しで読み直す
      loading = undefined;
      throw error;
    });
    const groups = await loading;

    const direct = new Set<unknown>(
      groups.filter(({ users }) => users.has(userObjectId)).map((g) => g.name),
    );
    // 判定に使うのは direct だけなので、継承は 1 段で止まる
    return new Set(
      groups
        .filter(
          ({ name, children }) =>
            direct.has(name) || children.some((child) => direct.has(child)),
        )
        .map(({ name }) => name),
    );
  };
}

/** 1 人分の所属グループを返す。複数回解決するなら `createGroupResolver()` を使い回す。 */
export function getUserGroups(
  ctx: CacheContext,
  userObjectId: string,
): Promise<ReadonlySet<string>> {
  return createGroupResolver(ctx)(userObjectId);
}
