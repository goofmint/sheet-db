import { cors } from "hono/cors";
import { PARSE_HEADERS } from "./parse-headers.ts";

/**
 * Parse 互換 API の CORS。認証情報は Cookie ではなくヘッダーか本文で明示的に
 * 送られるため、全オリジンを許可し、資格情報付きのリクエストは許可しない。
 */
export const parseCors = cors({
  origin: "*",
  allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowHeaders: [...Object.values(PARSE_HEADERS), "Content-Type"],
  exposeHeaders: ["Retry-After"],
});
