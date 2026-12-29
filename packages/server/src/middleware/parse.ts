import { createMiddleware } from "hono/factory";
import type { Principal } from "../acl/index.ts";
import type { Session } from "../auth/index.ts";
import { getConfig, getSecret } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import type { AppEnv } from "../env.ts";
import { operationForbidden } from "../errors/index.ts";
import { timingSafeEqual } from "../utils/timing-safe-equal.ts";
import { BODY_CONTENT_TYPE_HEADER, PARSE_HEADERS } from "./parse-headers.ts";

/** 認証済みの Parse リクエストの情報。ルートでは `c.var.parse` で参照する。 */
export interface ParseContext {
  applicationId: string;
  /** 検証済みのマスターキーが付いているか。不一致のリクエストはルートに届かない。 */
  isMaster: boolean;
  /** 未検証のセッショントークン。 */
  sessionToken?: string;
  /**
   * 本文の `_ContentType`。SDK が Base64 で送るファイルの MIME タイプで、
   * 省略されていれば `application/octet-stream`。Base64 の本文でなければ無い。
   */
  contentType?: string;
  /** `_method` による上書きを反映した HTTP メソッド。 */
  method: string;
}

/** Parse 互換 API のルートに渡す Hono の環境型。 */
export interface ParseEnv extends AppEnv {
  Variables: {
    parse: ParseContext;
    /** 検証済みのセッション。`resolveSession` / `requireSession` が設定する。 */
    session?: Session;
    /** ACL を評価する主体。`principalFromContext` が設定する。 */
    principal?: Promise<Principal>;
  };
}

const unauthorized = () => operationForbidden("unauthorized", 403);

/**
 * App ID と、設定で必須の場合は REST API キーを検証し、`ParseContext` を設定する。
 * マスターキーは任意だが、送られてきて一致しなければ拒否する（設計 §6.4）。
 */
export const parseAuth = createMiddleware<ParseEnv>(async (c, next) => {
  const applicationId = c.req.header(PARSE_HEADERS.applicationId);
  if (
    !applicationId ||
    !(await timingSafeEqual(applicationId, getSecret(c.env, "APPLICATION_ID")))
  ) {
    throw unauthorized();
  }

  if (await getConfig(createDb(c.env.DB), c.env, "require_rest_api_key")) {
    const restApiKey = c.req.header(PARSE_HEADERS.restApiKey);
    if (
      !restApiKey ||
      !(await timingSafeEqual(restApiKey, getSecret(c.env, "REST_API_KEY")))
    ) {
      throw unauthorized();
    }
  }

  const masterKey = c.req.header(PARSE_HEADERS.masterKey);
  if (
    masterKey &&
    !(await timingSafeEqual(masterKey, getSecret(c.env, "MASTER_KEY")))
  ) {
    throw unauthorized();
  }

  const sessionToken = c.req.header(PARSE_HEADERS.sessionToken);
  const contentType = c.req.header(BODY_CONTENT_TYPE_HEADER);
  c.set("parse", {
    applicationId,
    isMaster: Boolean(masterKey),
    ...(sessionToken && { sessionToken }),
    ...(contentType && { contentType }),
    method: c.req.method,
  });
  await next();
});
