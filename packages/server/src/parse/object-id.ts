import { z } from "zod";

const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const OBJECT_ID_LENGTH = 10;

/** `objectId` の形式（10 文字の英数字）を検証するスキーマ。 */
export const objectIdSchema = z.string().regex(/^[A-Za-z0-9]{10}$/);

/** 1 バイトに収まる 62 の最大の倍数。これ以上の値は剰余が偏るため棄却する。 */
const REJECTION_THRESHOLD = 256 - (256 % ALPHABET.length);

/** `length` バイトの乱数を返す関数。 */
export type RandomBytes = (length: number) => Uint8Array;

/** 暗号論的に安全な既定の乱数源。 */
export const cryptoRandomBytes: RandomBytes = (length) =>
  crypto.getRandomValues(new Uint8Array(length));

/**
 * Parse と同形式の `objectId`（10 文字の英数字、設計 §2.1）を生成する。
 *
 * シート内の一意性は保証しない。衝突の確認は、直列化された書き込み処理の中で行う。
 */
export function generateObjectId(
  random: RandomBytes = cryptoRandomBytes,
): string {
  let id = "";
  while (id.length < OBJECT_ID_LENGTH) {
    const needed = OBJECT_ID_LENGTH - id.length;
    const bytes = random(needed);
    if (bytes.length !== needed) {
      // 空配列を返し続ける乱数源による無限ループを防ぐ。
      throw new RangeError("乱数源が要求した長さのバイト列を返しませんでした");
    }
    for (const byte of bytes) {
      if (byte < REJECTION_THRESHOLD) {
        id += ALPHABET.charAt(byte % ALPHABET.length);
      }
    }
  }
  return id;
}

/** `objectId` の形式（10 文字の英数字）として正しいかを返す。 */
export function isValidObjectId(value: string): boolean {
  return objectIdSchema.safeParse(value).success;
}
