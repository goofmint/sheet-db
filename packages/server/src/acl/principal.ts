import type { Context } from "hono";
import type { ParseEnv } from "../middleware/parse.ts";
import { resolveSession } from "../middleware/session.ts";
import type { Principal } from "./evaluate.ts";

/** ユーザーが所属するグループ名（`role:` は付けない）を返す関数。 */
export type ResolveGroups = (
  userObjectId: string,
) => Promise<ReadonlySet<string>>;

export interface PrincipalOptions {
  /** 省略時はどのグループにも所属しないものとして扱う。 */
  resolveGroups?: ResolveGroups;
}

async function buildPrincipal(
  c: Context<ParseEnv>,
  resolveGroups: ResolveGroups | undefined,
): Promise<Principal> {
  const { isMaster } = c.var.parse;
  const userObjectId = (await resolveSession(c))?.userObjectId;
  if (userObjectId === undefined) return { isMaster, groups: new Set() };
  return {
    isMaster,
    userObjectId,
    groups: (await resolveGroups?.(userObjectId)) ?? new Set(),
  };
}

/**
 * リクエストの主体を返す。セッションが無効または期限切れなら 209。
 * マスターキーのリクエストと匿名のリクエストでは `resolveGroups` を呼ばない。
 *
 * 結果はリクエスト内で再利用するため、`resolveGroups` は最初の呼び出しの指定だけが
 * 使われる。並行して呼んでも 1 回で済むよう、Promise のまま保持する。
 */
export function principalFromContext(
  c: Context<ParseEnv>,
  { resolveGroups }: PrincipalOptions = {},
): Promise<Principal> {
  const cached = c.var.principal;
  if (cached) return cached;
  const principal = buildPrincipal(c, resolveGroups);
  c.set("principal", principal);
  return principal;
}
