import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import {
  cacheContextFromHono,
  invalidateSheetCache,
  listSheetCacheStatus,
  warmSheetCaches,
} from "../cache/index.ts";
import { createDb } from "../db/index.ts";
import { errorResponse, handleValidation } from "../errors/index.ts";
import { MASTER_KEY_SECURITY, requireMaster } from "../middleware/master.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { assertSheetName } from "../sheets/index.ts";

/** Parse の組み込みクラスは、対応する既定シートとして扱う。 */
const BUILT_IN_CLASSES: ReadonlyMap<string, string> = new Map([
  ["_User", "_Users"],
  ["_Role", "_Groups"],
]);

/** クラス名かシート名（`_Users` なども可）からシート名を返す。使えない名前なら 103。 */
function cachedSheetNameOf(className: string): string {
  const sheetName = BUILT_IN_CLASSES.get(className) ?? className;
  assertSheetName(sheetName, { system: true });
  return sheetName;
}

const invalidateRoute = createRoute({
  method: "post",
  path: "/_sheetdb/cache/invalidate",
  summary: "キャッシュの無効化",
  description:
    "シートのキャッシュを破棄し、次の読み取りでシートから取得させる。本文を省略すると全シートが対象になる。省略するときは Content-Type も付けない。",
  security: [{ [MASTER_KEY_SECURITY]: [] }],
  request: {
    body: {
      required: false,
      content: {
        "application/json": {
          // 項目名の誤りを、全シートの指定と取り違えない
          schema: z.strictObject({
            className: z.string().optional().openapi({
              description:
                "対象のクラス名またはシート名。省略すると全シートを対象にする",
              example: "GameScore",
            }),
            refresh: z.boolean().optional().openapi({
              description:
                "true なら、応答後にバックグラウンドで取得し直す（既定 false）",
            }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "破棄したシート。キャッシュが無かったシートは含まない",
      content: {
        "application/json": {
          schema: z.object({
            invalidated: z
              .array(z.string())
              .openapi({ example: ["GameScore"] }),
          }),
        },
      },
    },
    400: errorResponse(103, 111, 142),
    403: errorResponse(119),
    415: errorResponse(142),
    429: errorResponse(155),
    500: errorResponse(1),
  },
});

const statusRoute = createRoute({
  method: "get",
  path: "/_sheetdb/cache/status",
  summary: "キャッシュの状態",
  description: "キャッシュ済みのシートを、期限切れも含めて名前順に返す。",
  security: [{ [MASTER_KEY_SECURITY]: [] }],
  responses: {
    200: {
      description: "キャッシュ済みのシート",
      content: {
        "application/json": {
          schema: z.object({
            results: z.array(
              z.object({
                sheetName: z.string().openapi({ example: "GameScore" }),
                fetchedAt: z.iso.datetime(),
                expiresAt: z.iso.datetime(),
                rowCount: z.int().openapi({
                  description: "シートの最終行番号（1〜2 行目と空欄行を含む）",
                }),
                refreshing: z.boolean().openapi({ description: "再取得中か" }),
              }),
            ),
          }),
        },
      },
    },
    403: errorResponse(119),
    429: errorResponse(155),
    500: errorResponse(1),
  },
});

/** キャッシュを管理する、SheetDB 独自のルート（設計 §4.2）。 */
export const cache = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
});

// 入力の検証より先に拒否する
const masterOnly: MiddlewareHandler<ParseEnv> = async (c, next) => {
  requireMaster(c);
  await next();
};
cache.use("/_sheetdb/cache/*", masterOnly);

cache.openapi(invalidateRoute, async (c) => {
  const { className, refresh = false } = c.req.valid("json");
  const sheetName =
    className === undefined ? undefined : cachedSheetNameOf(className);

  const ctx = cacheContextFromHono(c);
  const invalidated = await invalidateSheetCache(ctx.db, sheetName);
  if (refresh) {
    // 指定されたシートは、キャッシュが無かった場合も取得する
    const targets = sheetName === undefined ? invalidated : [sheetName];
    ctx.waitUntil(warmSheetCaches(ctx, targets));
  }
  return c.json({ invalidated }, 200);
});

cache.openapi(statusRoute, async (c) => {
  const sheets = await listSheetCacheStatus(createDb(c.env.DB));
  const results = sheets.map(({ fetchedAt, expiresAt, ...sheet }) => ({
    ...sheet,
    fetchedAt: fetchedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  }));
  return c.json({ results }, 200);
});
