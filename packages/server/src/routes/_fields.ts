import { z } from "zod";
import { invalidKeyName } from "../errors/index.ts";
import { objectIdSchema } from "../parse/index.ts";

/** ACL カラムや `_password_hash` を、クライアントから直接書けないようにする。 */
export function assertNoReservedKeys(
  fields: Readonly<Record<string, unknown>>,
): void {
  const name = Object.keys(fields).find((key) => key.startsWith("_"));
  if (name !== undefined) throw invalidKeyName(`Invalid key name: ${name}`);
}

/** クライアントが指定した objectId を検証する。マスターキーが無ければ 105。 */
export function parseCustomObjectId(value: unknown, isMaster: boolean): string {
  if (!isMaster) {
    throw invalidKeyName("objectId is an invalid field name.");
  }
  // エラーに項目名を含めるため、オブジェクトとして検証する
  return z.object({ objectId: objectIdSchema }).parse({ objectId: value })
    .objectId;
}

/** 更新の本文に含まれる objectId を検証する。パスと異なれば 105。 */
export function assertSameObjectId(value: unknown, objectId: string): void {
  if (value !== undefined && value !== objectId) {
    throw invalidKeyName("objectId cannot be changed.");
  }
}
