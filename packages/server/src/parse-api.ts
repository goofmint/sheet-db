import { OpenAPIHono } from "@hono/zod-openapi";
import type { Context, ExecutionContext } from "hono";
import type { AppEnv } from "./env.ts";
import {
  handleError,
  handleNotFound,
  handleValidation,
} from "./errors/index.ts";
import { normalizeBodyTransport } from "./middleware/body-transport.ts";
import { parseCors } from "./middleware/cors.ts";
import { BASE_PATH_HEADER, PARSE_HEADERS } from "./middleware/parse-headers.ts";
import { parseAuth, type ParseEnv } from "./middleware/parse.ts";
import { auth } from "./routes/auth.ts";
import { createBatch } from "./routes/batch.ts";
import { classes } from "./routes/classes.ts";
import { emailPages } from "./routes/email-pages.ts";
import { email } from "./routes/email.ts";
import { users } from "./routes/users.ts";

/** Parse 互換 API の既定のベースパス（設計 §4.1）。 */
export const DEFAULT_PARSE_BASE_PATH = "/parse";

/**
 * マスターキーの OpenAPI セキュリティスキーム名。マスターキー必須のルートは
 * `createRoute()` に `security: [{ [MASTER_KEY_SECURITY]: [] }]` を指定する。
 */
export const MASTER_KEY_SECURITY = "masterKey";

/**
 * Parse 互換 API のルートを登録するアプリを組み立てる。
 * ルートのパスはベースパスを除いて書く（例: `/classes/:className`）。
 *
 * 返り値に追加したルートは、すべて `parseAuth` による App ID の検証を受ける。
 * メールのリンク先（`/apps/:appId/*`）のようにヘッダーを送れないルートは、
 * この関数の中で `api.use(parseAuth)` より前に登録すること。
 */
export function createParseApi() {
  const api = new OpenAPIHono<ParseEnv>({ defaultHook: handleValidation });
  api.onError(handleError);
  api.notFound(handleNotFound);
  api.openAPIRegistry.registerComponent(
    "securitySchemes",
    MASTER_KEY_SECURITY,
    {
      type: "apiKey",
      in: "header",
      name: PARSE_HEADERS.masterKey,
      description: "マスターキー。ACL をバイパスする。",
    },
  );
  api.route("/", emailPages);
  api.use(parseAuth);
  api.route("/", auth);
  api.route("/", email);
  api.route("/", users);
  api.route("/", classes);
  api.route(
    "/",
    createBatch((request, c) =>
      api.fetch(request, c.env, executionContextOf(c)),
    ),
  );
  return api;
}

/** Workers 以外（テストなど）では実行コンテキストが無く、参照すると例外になる。 */
function executionContextOf<E extends AppEnv>(
  c: Context<E>,
): ExecutionContext | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

/**
 * Parse 互換 API をベースパスにマウントする。
 * `_method` による上書きはルートの選択より前に反映する必要があるため、
 * リクエストを組み立て直してから `api` に渡す。
 * ルートが `/` 始まりの `Location` を返したら、ベースパスを付ける。
 */
export function mountParseApi(
  app: OpenAPIHono<AppEnv>,
  api: OpenAPIHono<ParseEnv>,
  basePath: string,
): void {
  const path = `${basePath}/*`;
  app.use(path, parseCors);
  app.all(path, async (c) => {
    const url = new URL(c.req.url);
    url.pathname = url.pathname.slice(basePath.length) || "/";
    const request = await normalizeBodyTransport(c.req.raw, url);
    request.headers.set(BASE_PATH_HEADER, basePath);
    const response = await api.fetch(request, c.env, executionContextOf(c));
    const location = response.headers.get("location");
    if (location?.startsWith("/")) {
      response.headers.set("location", `${basePath}${location}`);
    }
    return response;
  });
}
