import { aclColumn, type AclOperation } from "@sheetdb/shared";
import { objectNotFound } from "../errors/index.ts";
import type { AclColumns } from "./convert.ts";

/** ACL を評価する対象となる、リクエストの主体。 */
export interface Principal {
  /** 検証済みのマスターキーが付いているか。 */
  readonly isMaster: boolean;
  /** 認証済みユーザーの objectId。匿名なら undefined。 */
  readonly userObjectId?: string;
  /** ユーザーが所属するグループ名（`role:` は付けない）。 */
  readonly groups: ReadonlySet<string>;
}

/**
 * 行の ACL が操作を許可するかを、マスターキー → public → groups → users の順に
 * 判定する（設計 §3.2）。どれか 1 つでも許可すれば true。
 *
 * 欠けているカラムや型の合わない値は、権限なしとして扱う。
 */
export function evaluateAcl(
  acl: Readonly<Partial<AclColumns>>,
  op: AclOperation,
  principal: Principal,
): boolean {
  if (principal.isMaster) return true;
  if (acl[aclColumn("public", op)] === true) return true;

  const { userObjectId, groups } = principal;
  if (userObjectId === undefined) return false;

  // 文字列にも includes があり部分一致してしまうため、配列であることを確かめる。
  const allowedGroups: unknown = acl[aclColumn("groups", op)];
  if (
    Array.isArray(allowedGroups) &&
    allowedGroups.some((name: string) => groups.has(name))
  ) {
    return true;
  }
  const allowedUsers: unknown = acl[aclColumn("users", op)];
  return Array.isArray(allowedUsers) && allowedUsers.includes(userObjectId);
}

/** 行を取得できるか。クエリでは false の行を結果から除く。 */
export function canRead(
  acl: Readonly<Partial<AclColumns>>,
  principal: Principal,
): boolean {
  return evaluateAcl(acl, "read", principal);
}

/** 行を更新できるか。 */
export function canUpdate(
  acl: Readonly<Partial<AclColumns>>,
  principal: Principal,
): boolean {
  return evaluateAcl(acl, "update", principal);
}

/** 行を削除できるか。 */
export function canDelete(
  acl: Readonly<Partial<AclColumns>>,
  principal: Principal,
): boolean {
  return evaluateAcl(acl, "delete", principal);
}

/**
 * 単体の取得・更新・削除で、許可が無ければ 101 を投げる。
 * 行が存在しない場合と同じエラーにして、行の存在を漏らさない。
 */
export function assertCan(
  acl: Readonly<Partial<AclColumns>>,
  op: AclOperation,
  principal: Principal,
): void {
  if (!evaluateAcl(acl, op, principal)) throw objectNotFound();
}
