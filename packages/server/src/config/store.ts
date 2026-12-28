import {
  CONFIG_DEFAULTS,
  isConfigKey,
  isEncryptedConfigKey,
  type ConfigKey,
  type ConfigValueTypes,
  type ResolvedConfig,
} from "@sheetdb/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { configs } from "../db/schema.ts";
import type { SecretBindings } from "../env.ts";
import { decodeConfigValue, encodeConfigValue } from "./codec.ts";
import { decryptValue, encryptValue } from "./crypto.ts";
import { ConfigError } from "./errors.ts";
import { getSecret } from "./secrets.ts";

/** 暗号化対象のキーを扱うときだけ参照する。 */
export type ConfigEnv = Pick<SecretBindings, "CONFIG_ENCRYPTION_KEY">;

/** 呼び出し側の変更が共有の定数に及ばないよう、毎回コピーを返す。 */
const defaultConfig = (): ResolvedConfig => structuredClone(CONFIG_DEFAULTS);

async function readValue<K extends ConfigKey>(
  env: ConfigEnv,
  key: K,
  stored: string,
): Promise<ConfigValueTypes[K]> {
  const raw = isEncryptedConfigKey(key)
    ? await decryptValue(stored, getSecret(env, "CONFIG_ENCRYPTION_KEY"))
    : stored;
  return decodeConfigValue(key, raw);
}

/** 設定を 1 件読み出す。行が無ければ既定値、既定値も無ければ undefined。 */
export async function getConfig<K extends ConfigKey>(
  db: Db,
  env: ConfigEnv,
  key: K,
): Promise<ResolvedConfig[K]> {
  const [row] = await db
    .select({ value: configs.value })
    .from(configs)
    .where(eq(configs.key, key));
  if (row) return readValue(env, key, row.value);

  return defaultConfig()[key];
}

/**
 * 全設定を読み出し、既定値を適用して返す。未知のキーの行は無視する。
 * 復号済みの秘匿値を含むため、結果をそのままログやレスポンスに出さないこと。
 */
export async function getAllConfig(
  db: Db,
  env: ConfigEnv,
): Promise<ResolvedConfig> {
  const rows = await db
    .select({ key: configs.key, value: configs.value })
    .from(configs);
  const entries = await Promise.all(
    rows.map(async ({ key, value }) =>
      isConfigKey(key) ? [[key, await readValue(env, key, value)]] : [],
    ),
  );
  return {
    ...defaultConfig(),
    ...(Object.fromEntries(entries.flat()) as Partial<ResolvedConfig>),
  };
}

/** 設定を保存する。暗号化するかどうかはキーで決まり、既存の行は値だけ更新する。 */
export async function setConfig<K extends ConfigKey>(
  db: Db,
  env: ConfigEnv,
  key: K,
  value: ConfigValueTypes[K],
): Promise<void> {
  const raw = encodeConfigValue(key, value);
  const stored = isEncryptedConfigKey(key)
    ? await encryptValue(raw, getSecret(env, "CONFIG_ENCRYPTION_KEY"))
    : raw;
  const now = Math.floor(Date.now() / 1000);

  try {
    await db
      .insert(configs)
      .values({ key, value: stored, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: configs.key,
        set: { value: stored, updatedAt: now },
      });
  } catch {
    // Drizzle のエラーはバインド値をメッセージに含むため引き継がない
    throw new ConfigError(`設定 ${key} を保存できません`);
  }
}
