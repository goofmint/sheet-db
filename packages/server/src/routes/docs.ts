import type { OpenAPIHono } from "@hono/zod-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { Hono } from "hono";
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

/**
 * API ドキュメントのルート（設計 §4.2）。認証は不要。
 * サーバーの URL は設定 `public_url` とし、未設定なら同じホストの `basePath` にする。
 */
export function createDocs(parseApi: OpenAPIHono<ParseEnv>, basePath: string) {
  return new Hono<AppEnv>()
    .get("/openapi.json", async (c) => {
      const db = createDb(c.env.DB);
      const [publicUrl, requireRestApiKey] = await Promise.all([
        getConfig(db, c.env, "public_url"),
        getConfig(db, c.env, "require_rest_api_key"),
      ]);
      const serverUrl = publicUrl?.replace(/\/+$/, "") || basePath || "/";
      return c.json(
        buildOpenApiDocument(parseApi, { serverUrl, requireRestApiKey }),
      );
    })
    .get(
      "/docs",
      Scalar({
        url: "/openapi.json",
        pageTitle: "SheetDB API",
        cdn: SCALAR_CDN_URL,
        // 入力されたキーや API の内容を外部のサービスに送らない
        telemetry: false,
        agent: { disabled: true },
        showDeveloperTools: "never",
      }),
    );
}
