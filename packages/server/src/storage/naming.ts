import { cryptoRandomBytes, type RandomBytes } from "../parse/index.ts";

const RANDOM_BYTES = 16;
const MAX_ORIGINAL_NAME_LENGTH = 255;

/** 末尾の拡張子。先頭のドットだけの名前（`.png`）は拡張子とみなさない。 */
const EXTENSION = /[^/\\]\.([a-z0-9]{1,10})$/;

/**
 * ストレージ上のファイル名（設計 §7）を生成する。
 *
 * `SHA-256(objectId + 元のファイル名 + ランダム 16 バイト)` の 16 進 64 文字に、
 * 元の拡張子を小文字で付ける。拡張子が英数字 1〜10 文字でなければ付けない。
 * `objectId` は `_Files` の行に付けるものと同じ値を渡す。
 */
export async function hashedFileName(
  objectId: string,
  originalName: string,
  random: RandomBytes = cryptoRandomBytes,
): Promise<string> {
  const salt = random(RANDOM_BYTES);
  if (salt.length !== RANDOM_BYTES) {
    throw new RangeError("乱数源が要求した長さのバイト列を返しませんでした");
  }
  const name = new TextEncoder().encode(objectId + originalName);
  const input = new Uint8Array(name.length + salt.length);
  input.set(name);
  input.set(salt, name.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  const hash = Array.from(digest, (b) => b.toString(16).padStart(2, "0"));
  const extension = EXTENSION.exec(originalName.toLowerCase())?.[1];
  return hash.join("") + (extension === undefined ? "" : `.${extension}`);
}

/** `hashedFileName()` が返す形式かどうかを返す。 */
export function isHashedFileName(value: string): boolean {
  return /^[0-9a-f]{64}(\.[a-z0-9]{1,10})?$/.test(value);
}

/**
 * 元のファイル名を `_Files.originalName` に保存できる形にする。
 * パス区切りと制御文字を取り除き、255 文字（コードポイント）で切り詰める。
 * 何も残らなければ空文字を返す。
 */
export function sanitizeOriginalName(name: string): string {
  const cleaned = name.toWellFormed().replace(/[/\\\p{Cc}]/gu, "");
  return Array.from(cleaned).slice(0, MAX_ORIGINAL_NAME_LENGTH).join("");
}
