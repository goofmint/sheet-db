import { and, eq } from "drizzle-orm";
import { ConfigError, updateConfigs, type ConfigEnv } from "../config/index.ts";
import type { Db } from "../db/index.ts";
import { configs } from "../db/schema.ts";
import { toBase64Url } from "../encoding/base64.ts";
import { cryptoRandomBytes } from "../parse/index.ts";
import { hashSetupSecret } from "./token.ts";

const STATE_BYTES = 32;

/** 別のセットアップトークンで使い回せないよう、トークンと組にして保存する。 */
const stateHash = (state: string, token: string) =>
  hashSetupSecret(`${state}.${token}`);

/** OAuth の `state` を発行する。以前の `state` は使えなくなる。 */
export async function issueOAuthState(
  db: Db,
  env: ConfigEnv,
  token: string,
): Promise<string> {
  const state = toBase64Url(cryptoRandomBytes(STATE_BYTES));
  await updateConfigs(db, env, {
    set: { setup_oauth_state_hash: await stateHash(state, token) },
  });
  return state;
}

/**
 * `state` を検証し、一致すれば消費する。1 文の DELETE で照合と削除を行うため、
 * 同時に呼ばれても成功するのは 1 回だけ。
 */
export async function consumeOAuthState(
  db: Db,
  state: string,
  token: string,
): Promise<boolean> {
  const hash = await stateHash(state, token);
  try {
    const rows = await db
      .delete(configs)
      .where(
        and(eq(configs.key, "setup_oauth_state_hash"), eq(configs.value, hash)),
      )
      .returning({ key: configs.key });
    return rows.length > 0;
  } catch {
    // Drizzle のエラーはバインド値をメッセージに含むため引き継がない
    throw new ConfigError("設定 setup_oauth_state_hash を更新できません");
  }
}
