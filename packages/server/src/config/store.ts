import {
  CONFIG_DEFAULTS,
  isConfigKey,
  isEncryptedConfigKey,
  type ConfigKey,
  type ConfigValueTypes,
  type ResolvedConfig,
} from "@sheetdb/shared";
import { eq, inArray } from "drizzle-orm";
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
 * 複数の設定を 1 回の読み出しで取得する。同時に書き換えられる値どうしの
 * 組み合わせがずれない。値の扱いは `getConfig` と同じ。
 */
export async function getConfigs<K extends ConfigKey>(
  db: Db,
  env: ConfigEnv,
  keys: readonly K[],
): Promise<Pick<ResolvedConfig, K>> {
  const rows = await db
    .select({ key: configs.key, value: configs.value })
    .from(configs)
    .where(inArray(configs.key, [...keys]));
  const stored = new Map(rows.map(({ key, value }) => [key, value]));
  const defaults = defaultConfig();
  const entries = await Promise.all(
    keys.map(async (key) => {
      const raw = stored.get(key);
      return [
        key,
        raw === undefined ? defaults[key] : await readValue(env, key, raw),
      ] as const;
    }),
  );
  return Object.fromEntries(entries) as Pick<ResolvedConfig, K>;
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

/** 保存する文字列にする。暗号化するかどうかはキーで決まる。 */
async function storedValue<K extends ConfigKey>(
  env: ConfigEnv,
  key: K,
  value: ConfigValueTypes[K],
): Promise<string> {
  const raw = encodeConfigValue(key, value);
  return isEncryptedConfigKey(key)
    ? encryptValue(raw, getSecret(env, "CONFIG_ENCRYPTION_KEY"))
    : raw;
}

function upsert(db: Db, key: ConfigKey, value: string) {
  const now = Math.floor(Date.now() / 1000);
  return db
    .insert(configs)
    .values({ key, value, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: configs.key,
      set: { value, updatedAt: now },
    });
}

/** 設定を保存する。暗号化するかどうかはキーで決まり、既存の行は値だけ更新する。 */
export async function setConfig<K extends ConfigKey>(
  db: Db,
  env: ConfigEnv,
  key: K,
  value: ConfigValueTypes[K],
): Promise<void> {
  const stored = await storedValue(env, key, value);
  try {
    await upsert(db, key, stored);
  } catch {
    // Drizzle のエラーはバインド値をメッセージに含むため引き継がない
    throw new ConfigError(`設定 ${key} を保存できません`);
  }
}

/** 複数の設定の保存と削除を不可分に行う。`remove` は `set` より先に処理する。 */
export async function updateConfigs(
  db: Db,
  env: ConfigEnv,
  {
    set = {},
    remove = [],
  }: { set?: Partial<ConfigValueTypes>; remove?: readonly ConfigKey[] },
): Promise<void> {
  const keys = Object.keys(set) as (keyof typeof set)[];
  const entries = await Promise.all(
    keys.map(async (key) => {
      const value = set[key];
      return value === undefined
        ? []
        : [{ key, value: await storedValue(env, key, value) }];
    }),
  );
  try {
    await db.batch([
      db.delete(configs).where(inArray(configs.key, [...remove])),
      ...entries.flat().map(({ key, value }) => upsert(db, key, value)),
    ]);
  } catch {
    throw new ConfigError(
      `設定 ${[...keys, ...remove].join(", ")} を更新できません`,
    );
  }
}
