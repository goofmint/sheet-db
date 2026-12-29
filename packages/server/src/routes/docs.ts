import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Handler } from "hono";
import { Scalar } from "@scalar/hono-api-reference";
import { getConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import type { AppEnv } from "../env.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { buildOpenApiDocument } from "../openapi.ts";

/**
 * 画面の本体を読み込む URL。このページにはマスターキーを入力しうるため、
 * 内容が変わらないようバージョンを固定する。
 */
export const SCALAR_CDN_URL =
  "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.89.0";

const openApiRoute = createRoute({
  method: "get",
  path: "/openapi.json",
  summary: "OpenAPI の文書",
  responses: {
    200: {
      description: "実装済みのルートを載せた OpenAPI 3.1 の文書",
      content: {
        "application/json": {
          schema: z.looseObject({ openapi: z.string() }),
        },
      },
    },
  },
});

const docsRoute = createRoute({
  method: "get",
  path: "/docs",
  summary: "API ドキュメントの画面",
  responses: {
    200: {
      description: "`/openapi.json` を表示する HTML",
      content: { "text/html": { schema: z.string() } },
    },
  },
});

/**
 * API ドキュメントのルート（設計 §4.2）。認証は不要。
 * サーバーの URL は設定 `public_url` とし、未設定なら同じホストの `basePath` にする。
 */
export function createDocs(parseApi: OpenAPIHono<ParseEnv>, basePath: string) {
  return new OpenAPIHono<AppEnv>()
    .openapi(openApiRoute, async (c) => {
      const db = createDb(c.env.DB);
      const [publicUrl, requireRestApiKey] = await Promise.all([
        getConfig(db, c.env, "public_url"),
        getConfig(db, c.env, "require_rest_api_key"),
      ]);
      const serverUrl = publicUrl?.replace(/\/+$/, "") || basePath || "/";
      return c.json(
        buildOpenApiDocument(parseApi, { serverUrl, requireRestApiKey }),
        200,
      );
    })
    .openapi(
      docsRoute,
      Scalar({
        url: "/openapi.json",
        pageTitle: "SheetDB API",
        cdn: SCALAR_CDN_URL,
        // 入力されたキーや API の内容を外部のサービスに送らない
        telemetry: false,
        agent: { disabled: true },
        hideOpenInAiLinks: true,
        showDeveloperTools: "never",
        // ミドルウェア型だが、next() を呼ばず必ず HTML を返す
      }) as Handler<AppEnv, string, object, Promise<Response>>,
    );
}
