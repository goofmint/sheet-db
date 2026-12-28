import type { SecretName } from "@sheetdb/shared";
import type { SecretBindings } from "../env.ts";
import { ConfigError } from "./errors.ts";

/** Workers Secret を返す。未設定または空文字なら Secret 名だけを含むエラーにする。 */
export function getSecret(env: SecretBindings, name: SecretName): string {
  const value = env[name];
  if (!value) {
    throw new ConfigError(`Workers Secret ${name} が設定されていません`);
  }
  return value;
}
