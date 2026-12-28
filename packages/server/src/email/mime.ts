import { z } from "zod";
import { toBase64 } from "../encoding/base64.ts";
import { cryptoRandomBytes, type RandomBytes } from "../parse/index.ts";
import type { EmailMessage } from "./provider.ts";

const CRLF = "\r\n";
const LINE_LENGTH = 76;
/** ヘッダー名を足しても 1 行が 76 文字に収まる、encoded-word 1 個分の元バイト数。 */
const ENCODED_WORD_BYTES = 39;
const ID_BYTES = 16;

/** ヘッダーにそのまま書けるアドレス。改行や `<>` を含むものは通さない。 */
export const emailAddressSchema = z.email().max(254);

/** 改行などの制御文字は、ヘッダーの追加（インジェクション）に使えるため拒否する。 */
const headerTextSchema = z.string().regex(/^\P{Cc}*$/u);

export interface EmailSender {
  address: string;
  /** 表示名。 */
  name?: string | undefined;
}

export interface MimeOptions {
  from: EmailSender;
  message: EmailMessage;
  /** `Date` ヘッダーの日時。 */
  date: Date;
  /** Message-ID と境界文字列の乱数源。テスト用。 */
  random?: RandomBytes;
}

const utf8 = (value: string) => new TextEncoder().encode(value);

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** RFC 2047 の encoded-word（UTF-8 / Base64）に変換する。文字の途中では分割しない。 */
function encodeWords(value: string): string {
  const chunks: string[] = [];
  let chunk = "";
  for (const char of value) {
    if (utf8(chunk + char).length > ENCODED_WORD_BYTES) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  chunks.push(chunk);
  return chunks
    .map((part) => `=?UTF-8?B?${toBase64(utf8(part))}?=`)
    .join(`${CRLF} `);
}

/** エンコードせずに 1 行で書ける ASCII かどうか。 */
const isPlain = (value: string, maxLength: number) =>
  value.length <= maxLength &&
  /^[ -~]*$/.test(value) &&
  !value.includes("=?") &&
  value.trim() === value;

function subjectHeader(subject: string): string {
  const name = "Subject: ";
  const plain = isPlain(subject, LINE_LENGTH - name.length);
  return name + (plain ? subject : encodeWords(subject));
}

function fromHeader({ address, name }: EmailSender): string {
  if (!name) return `From: ${address}`;
  const display = isPlain(name, LINE_LENGTH / 2)
    ? `"${name.replace(/["\\]/g, "\\$&")}"`
    : encodeWords(name);
  return `From: ${display}${CRLF} <${address}>`;
}

function bodyPart(contentType: string, body: string): string {
  // text パートの改行は CRLF が正規形（RFC 2046 §4.1.1）
  const encoded = toBase64(utf8(body.replace(/\r\n|\r|\n/g, CRLF)));
  return [
    `Content-Type: ${contentType}; charset=utf-8`,
    "Content-Transfer-Encoding: base64",
    "",
    ...(encoded.match(new RegExp(`.{1,${LINE_LENGTH}}`, "g")) ?? []),
  ].join(CRLF);
}

/**
 * RFC 5322 のメッセージ（multipart/alternative、本文は Base64）を組み立てる。
 * アドレスや件名、表示名が不正なら ZodError。値を含みうるため、呼び出し側で
 * 固定文言の例外に置き換えること。
 */
export function buildMimeMessage({
  from,
  message,
  date,
  random = cryptoRandomBytes,
}: MimeOptions): string {
  const sender = emailAddressSchema.parse(from.address);
  const to = emailAddressSchema.parse(message.to);
  const subject = headerTextSchema.parse(message.subject);
  const name = headerTextSchema.optional().parse(from.name);

  const domain = sender.slice(sender.lastIndexOf("@") + 1);
  // Base64 の本文に `_` は現れないため、境界文字列が本文と衝突しない
  const boundary = `=_${toHex(random(ID_BYTES))}`;

  return [
    fromHeader({ address: sender, name }),
    `To: ${to}`,
    subjectHeader(subject),
    // toUTCString() の "GMT" は RFC 5322 では廃止された表記
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${toHex(random(ID_BYTES))}@${domain}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative;${CRLF} boundary="${boundary}"`,
    "",
    `--${boundary}`,
    // 表示できる最後のパートが優先されるため、HTML を後に置く
    bodyPart("text/plain", message.text),
    `--${boundary}`,
    bodyPart("text/html", message.html),
    `--${boundary}--`,
    "",
  ].join(CRLF);
}
