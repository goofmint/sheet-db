import { z } from "zod";

/** バイト列を標準 Base64（パディングあり）にする。 */
export function toBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
}

/** バイト列を base64url（パディングなし）にする。 */
export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** 大きなファイルも扱うため、文字ごとの中間配列を作らずに変換する。 */
function decode(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 標準 Base64 をバイト列にするスキーマ。 */
export const base64Bytes = z.base64().transform(decode);

/** デコード後の長さが `length` バイトの標準 Base64 だけを受け付けるスキーマ。 */
export const base64BytesOf = (length: number) =>
  base64Bytes.refine((bytes) => bytes.length === length);

/** base64url（パディングなし）をバイト列にするスキーマ。 */
export const base64UrlBytes = z
  .base64url()
  .transform((value) =>
    decode(value.replaceAll("-", "+").replaceAll("_", "/")),
  );
