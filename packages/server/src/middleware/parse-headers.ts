/** Parse 互換 API が受け付けるリクエストヘッダー（設計 §4.1）。 */
export const PARSE_HEADERS = {
  applicationId: "X-Parse-Application-Id",
  restApiKey: "X-Parse-REST-API-Key",
  sessionToken: "X-Parse-Session-Token",
  masterKey: "X-Parse-Master-Key",
  revocableSession: "X-Parse-Revocable-Session",
  installationId: "X-Parse-Installation-Id",
  clientVersion: "X-Parse-Client-Version",
} as const;

/** Cloudflare が付ける、接続元の IP アドレスのヘッダー。 */
export const CLIENT_IP_HEADER = "CF-Connecting-IP";

/**
 * 本文の `_ContentType`（SDK が Base64 で送るファイルの MIME タイプ。省略時は補う）を
 * 認証ミドルウェアへ渡す内部用のヘッダー。本文自体は JSON のままなので、
 * `Content-Type` とは区別する。
 */
export const BODY_CONTENT_TYPE_HEADER = "X-Parse-Body-Content-Type";

/**
 * ベースパスをルートに渡す内部用のヘッダー。`mountParseApi()` が必ず上書きする
 * ため、クライアントが送った値は使われない。
 */
export const BASE_PATH_HEADER = "X-SheetDB-Base-Path";
