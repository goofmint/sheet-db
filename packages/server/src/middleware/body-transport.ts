import { z } from "zod";
import { validationError } from "../errors/index.ts";
import { BODY_CONTENT_TYPE_HEADER, PARSE_HEADERS } from "./parse-headers.ts";

/** ヘッダーへ移す本文の項目。 */
const FIELD_HEADERS = {
  _ApplicationId: PARSE_HEADERS.applicationId,
  _RestAPIKey: PARSE_HEADERS.restApiKey,
  _SessionToken: PARSE_HEADERS.sessionToken,
  _MasterKey: PARSE_HEADERS.masterKey,
  _RevocableSession: PARSE_HEADERS.revocableSession,
  _InstallationId: PARSE_HEADERS.installationId,
  _ClientVersion: PARSE_HEADERS.clientVersion,
  _ContentType: BODY_CONTENT_TYPE_HEADER,
} as const;
type HeaderField = keyof typeof FIELD_HEADERS;

const TRANSPORT_FIELDS: ReadonlySet<string> = new Set([
  ...Object.keys(FIELD_HEADERS),
  "_method",
  // SDK が付けるが、サーバーでは使わないもの
  "_JavaScriptKey",
  "_context",
  "_noBody",
]);

// 改行や非 ASCII 文字を含む値はヘッダーに設定できない
const headerValue = z
  .string()
  .regex(/^[\x20-\x7e]*$/, "Contains invalid characters")
  .optional();

const transportSchema = z.object({
  _ApplicationId: headerValue,
  _RestAPIKey: headerValue,
  _SessionToken: headerValue,
  _MasterKey: headerValue,
  _RevocableSession: headerValue,
  _InstallationId: headerValue,
  _ClientVersion: headerValue,
  _ContentType: headerValue,
  _method: z.enum(["GET", "POST", "PUT", "DELETE"]).optional(),
} satisfies Record<HeaderField | "_method", z.ZodType>);

/**
 * 認証前にメモリへ読み込む本文の上限。Parse Server の `maxUploadSize` の
 * 既定値（20 MB）に合わせている。
 */
export const MAX_TRANSPORT_BYTES = 20 * 1024 * 1024;

const JSON_WHITESPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);
const OPEN_BRACE = 0x7b;

/** 本文が JSON オブジェクトなら返す。それ以外（通常のテキストなど）は undefined。 */
function parseJsonObject(
  body: ArrayBuffer,
): Record<string, unknown> | undefined {
  // 大きなテキストファイルを無駄にデコードしないよう、先に先頭の文字を見る
  const first = new Uint8Array(body).find((byte) => !JSON_WHITESPACE.has(byte));
  if (first !== OPEN_BRACE) return undefined;
  try {
    return JSON.parse(new TextDecoder().decode(body)) as Record<
      string,
      unknown
    >;
  } catch {
    return undefined;
  }
}

/**
 * 本文を `limit` バイトまで読み込む。超えた時点で読み込みを止め、
 * 読み込み済みの分と残りをつないだストリームを返す。
 */
async function readUpTo(
  body: ReadableStream<Uint8Array>,
  limit: number,
): Promise<ArrayBuffer | ReadableStream<Uint8Array>> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(chunks).arrayBuffer();
    chunks.push(value);
    size += value.byteLength;
    if (size > limit) break;
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = chunks.shift() ?? (await reader.read()).value;
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

function mayCarryTransport(request: Request): boolean {
  if (request.method !== "POST") return false;
  const mediaType = request.headers.get("content-type")?.split(";")[0];
  return ["text/plain", "application/json"].includes(
    mediaType?.trim().toLowerCase() ?? "",
  );
}

/** ファイルのアップロードか。`url` はベースパスを除いた転送先。 */
const isFileUpload = (url: URL) => url.pathname.startsWith("/files/");

/**
 * 本文の項目をクエリパラメータに移した URL を返す。文字列以外は JSON 文字列にし、
 * 同名のパラメータが URL にあれば URL を優先する。
 */
export function withQueryParams(
  url: URL,
  data: Iterable<[string, unknown]>,
): URL {
  const target = new URL(url);
  for (const [key, value] of data) {
    if (url.searchParams.has(key)) continue;
    target.searchParams.set(
      key,
      typeof value === "string" ? value : JSON.stringify(value),
    );
  }
  return target;
}

/**
 * Parse SDK が本文に `_ApplicationId` や `_method` を含めて POST する形式を、
 * ヘッダーと本来のメソッドを使う通常のリクエストに直す（設計 §4.1）。
 * 該当しないリクエストの本文は変更しない。`url` は転送先の URL。
 */
export async function normalizeBodyTransport(
  request: Request,
  url: URL,
): Promise<Request> {
  // 内部用のヘッダーをクライアントから指定させない。
  // 通すと、上限を確かめていない本文を Base64 の JSON として読み込んでしまう
  const originalHeaders = new Headers(request.headers);
  originalHeaders.delete(BODY_CONTENT_TYPE_HEADER);
  // ヘッダーで認証するアップロードの本文は、JSON でもファイルの内容そのもの（Parse 準拠）
  const isRawFile =
    isFileUpload(url) && originalHeaders.has(PARSE_HEADERS.applicationId);
  if (!request.body || !mayCarryTransport(request) || isRawFile) {
    return new Request(new Request(url, request), { headers: originalHeaders });
  }

  const raw = await readUpTo(
    request.body as ReadableStream<Uint8Array>,
    MAX_TRANSPORT_BYTES,
  );
  const tooLarge = raw instanceof ReadableStream;
  // ヘッダーで認証するリクエストは大きくてもそのまま渡す
  if (tooLarge && !originalHeaders.has(PARSE_HEADERS.applicationId)) {
    await raw.cancel();
    throw validationError("Request body is too large.", 413);
  }
  const entries = Object.entries((!tooLarge && parseJsonObject(raw)) || {});
  const transport = entries.filter(([key]) => TRANSPORT_FIELDS.has(key));
  if (transport.length === 0) {
    return new Request(url, {
      method: request.method,
      headers: originalHeaders,
      body: raw,
    });
  }

  const { _method: method = "POST", ...fields } = transportSchema.parse(
    // ヘッダーを優先する項目は、本文の値を検証せずに無視する
    Object.fromEntries(
      transport.filter(
        ([key]) =>
          !(key in FIELD_HEADERS) ||
          !originalHeaders.has(FIELD_HEADERS[key as HeaderField]),
      ),
    ),
  );
  const headers = new Headers(originalHeaders);
  headers.delete("content-length");
  for (const [field, name] of Object.entries(FIELD_HEADERS)) {
    const value = fields[field as HeaderField];
    if (value) headers.set(name, value);
  }

  const data = entries.filter(([key]) => !TRANSPORT_FIELDS.has(key));
  if (method === "GET" || method === "DELETE") {
    headers.delete("content-type");
    return new Request(withQueryParams(url, data), { method, headers });
  }

  // 型の無いファイルでも、本文が Base64 の JSON であることをルートに伝える
  if (isFileUpload(url) && !headers.has(BODY_CONTENT_TYPE_HEADER)) {
    headers.set(BODY_CONTENT_TYPE_HEADER, "application/octet-stream");
  }
  headers.set("content-type", "application/json");
  return new Request(url, {
    method,
    headers,
    body: JSON.stringify(Object.fromEntries(data)),
  });
}
