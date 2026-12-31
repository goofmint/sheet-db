import { getConfigs, updateConfigs, type ConfigEnv } from "../config/index.ts";
import type { Db } from "../db/index.ts";
import { toBase64Url } from "../encoding/base64.ts";
import {
  cryptoRandomBytes,
  type Clock,
  type RandomBytes,
} from "../parse/index.ts";
import { timingSafeEqual } from "../utils/timing-safe-equal.ts";

const TOKEN_BYTES = 32;

/** セットアップトークンの有効期間（30 分、設計 §8.2）。 */
export const SETUP_TOKEN_TTL_SECONDS = 1800;

const systemClock: Clock = () => new Date();

const unixSeconds = (now: Clock) => Math.floor(now().getTime() / 1000);

/** D1 に平文を残さないための SHA-256（base64url）。 */
export async function hashSetupSecret(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return toBase64Url(new Uint8Array(digest));
}

export interface IssuedSetupToken {
  token: string;
  expiresAt: Date;
}

/**
 * セットアップトークンを発行する。以前のトークンは使えなくなる。
 * 返り値のトークンは、マスターキーを持つ呼び出し元以外に出さないこと。
 */
export async function issueSetupToken(
  db: Db,
  env: ConfigEnv,
  {
    now = systemClock,
    random = cryptoRandomBytes,
  }: { now?: Clock; random?: RandomBytes } = {},
): Promise<IssuedSetupToken> {
  const token = toBase64Url(random(TOKEN_BYTES));
  const expiresAt = unixSeconds(now) + SETUP_TOKEN_TTL_SECONDS;
  await updateConfigs(db, env, {
    set: {
      setup_token_hash: await hashSetupSecret(token),
      setup_token_expires_at: expiresAt,
    },
    remove: ["setup_oauth_state_hash"],
  });
  return { token, expiresAt: new Date(expiresAt * 1000) };
}

/** 発行済みのトークンと一致し、期限内かを返す。トークンは消費しない。 */
export async function isValidSetupToken(
  db: Db,
  env: ConfigEnv,
  token: string,
  now: Clock = systemClock,
): Promise<boolean> {
  const { setup_token_hash: hash, setup_token_expires_at: expiresAt } =
    await getConfigs(db, env, ["setup_token_hash", "setup_token_expires_at"]);
  if (hash === undefined || expiresAt === undefined) return false;
  const matches = await timingSafeEqual(await hashSetupSecret(token), hash);
  return matches && unixSeconds(now) < expiresAt;
}
