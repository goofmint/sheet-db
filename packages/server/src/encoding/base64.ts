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

/** 標準 Base64 をバイト列にするスキーマ。 */
export const base64Bytes = z
  .base64()
  .transform((value) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));

/** デコード後の長さが `length` バイトの標準 Base64 だけを受け付けるスキーマ。 */
export const base64BytesOf = (length: number) =>
  base64Bytes.refine((bytes) => bytes.length === length);

/** base64url（パディングなし）をバイト列にするスキーマ。 */
export const base64UrlBytes = z
  .base64url()
  .transform((value) =>
    Uint8Array.from(
      atob(value.replaceAll("-", "+").replaceAll("_", "/")),
      (c) => c.charCodeAt(0),
    ),
  );
