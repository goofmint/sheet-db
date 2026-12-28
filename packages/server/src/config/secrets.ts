import type { SecretName } from "@sheetdb/shared";
import { z } from "zod";
import type { SecretBindings } from "../env.ts";
import { ConfigError } from "./errors.ts";

const secretSchema = z.string().min(1);

/** Workers Secret を返す。未設定または空文字なら Secret 名だけを含むエラーにする。 */
export function getSecret(env: SecretBindings, name: SecretName): string {
  const result = secretSchema.safeParse(env[name]);
  if (!result.success) {
    throw new ConfigError(`Workers Secret ${name} が設定されていません`);
  }
  return result.data;
}
