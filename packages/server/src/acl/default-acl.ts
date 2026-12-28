import type { ParseAcl } from "@sheetdb/shared";
import { ConfigError, getConfig, type ConfigEnv } from "../config/index.ts";
import type { Db } from "../db/index.ts";
import { aclToColumns, normalizeAcl, type AclColumns } from "./convert.ts";

export interface CreateAclOptions {
  /** リクエストの `ACL` の値。無ければ undefined。 */
  bodyAcl: unknown;
  /** 保存先のシート名。Parse のクラス名（`_User`）ではなく `_Users` を渡す。 */
  sheetName: string;
  /** `loadDefaultAcl()` で読み出した既定 ACL。 */
  defaultAcl: ParseAcl;
  /** 新規ユーザーの objectId。`_Users` では必須。 */
  ownerObjectId?: string;
}

/**
 * 設定 `default_acl` を読み出して検証する。
 * 主体のキーは設定層では検証されないため、使えない値はここで ConfigError にする。
 */
export async function loadDefaultAcl(
  db: Db,
  env: ConfigEnv,
): Promise<ParseAcl> {
  const acl = await getConfig(db, env, "default_acl");
  try {
    return normalizeAcl(acl);
  } catch {
    // 設定の誤りをクライアントの入力エラー（111 / 142）として返さず、値も残さない
    throw new ConfigError("設定 default_acl の値が不正です");
  }
}

/**
 * 新規行の ACL カラムを決める（設計 §3.3）。結果は `validateObject()` の前に
 * 行の値へ合成する。`ACL` の不正な入力は `ParseError`（111 / 142）を投げる。
 */
export function resolveCreateAcl({
  bodyAcl,
  sheetName,
  defaultAcl,
  ownerObjectId,
}: CreateAclOptions): AclColumns {
  const acl =
    bodyAcl === undefined || bodyAcl === null
      ? undefined
      : normalizeAcl(bodyAcl);
  if (sheetName !== "_Users") return aclToColumns(acl ?? defaultAcl);

  if (ownerObjectId === undefined) {
    throw new Error("ownerObjectId is required to create a _Users row");
  }
  return aclToColumns({
    ...(acl ?? { "*": { read: true } }),
    // ACL を送っても、本人が自分のユーザーを操作できなくならないようにする（Parse 準拠）
    [ownerObjectId]: { read: true, write: true },
  });
}
