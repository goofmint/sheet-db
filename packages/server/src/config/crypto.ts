import { z } from "zod";
import { ConfigError } from "./errors.ts";

// 保存形式は設計 §8.3 を参照: v1:<IV の Base64>:<暗号文 + 認証タグの Base64>
const VERSION = "v1";
const ALGORITHM = "AES-GCM";
const KEY_BYTES = 32;
const IV_BYTES = 12;

function toBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
}

const base64Bytes = z
  .base64()
  .transform((value) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
const bytesOf = (length: number) =>
  base64Bytes.refine((bytes) => bytes.length === length);

const keySchema = bytesOf(KEY_BYTES);
const payloadSchema = z
  .string()
  .transform((value) => value.split(":"))
  .pipe(z.tuple([z.literal(VERSION), bytesOf(IV_BYTES), base64Bytes]));

async function importKey(
  keyB64: string,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const raw = keySchema.safeParse(keyB64);
  if (!raw.success) {
    throw new ConfigError("暗号鍵は Base64 で表した 32 バイトの値が必要です");
  }
  return crypto.subtle.importKey("raw", raw.data, ALGORITHM, false, [usage]);
}

/** 平文を AES-256-GCM で暗号化し、`v1:<IV>:<暗号文>` 形式で返す。 */
export async function encryptValue(
  plaintext: string,
  keyB64: string,
): Promise<string> {
  const key = await importKey(keyB64, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: ALGORITHM, iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  return [VERSION, toBase64(iv), toBase64(new Uint8Array(ciphertext))].join(
    ":",
  );
}

/** `encryptValue` の出力を復号する。形式不正・改ざん・鍵違いは ConfigError。 */
export async function decryptValue(
  payload: string,
  keyB64: string,
): Promise<string> {
  const key = await importKey(keyB64, "decrypt");
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new ConfigError("暗号化された値の形式が不正です");
  }
  const [, iv, ciphertext] = parsed.data;

  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      { name: ALGORITHM, iv },
      key,
      ciphertext,
    );
  } catch {
    throw new ConfigError("暗号化された値を復号できません");
  }
  return new TextDecoder().decode(plaintext);
}
