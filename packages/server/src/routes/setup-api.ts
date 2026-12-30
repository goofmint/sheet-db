import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { PARSE_ERROR_CODES } from "@sheetdb/shared";
import { createDb } from "../db/index.ts";
import { errorResponse } from "../errors/index.ts";
import { MASTER_KEY_SECURITY, requireMaster } from "../middleware/master.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { getSetupStatus, issueSetupToken } from "../setup/index.ts";

const security = [{ [MASTER_KEY_SECURITY]: [] }];

const tokenRoute = createRoute({
  method: "post",
  path: "/_sheetdb/setup/token",
  summary: "セットアップトークンの発行",
  description:
    "`/setup?token=...` を開くためのトークンを発行する。以前のトークンは無効になる。セットアップの完了後も、やり直すために発行できる。",
  security,
  responses: {
    200: {
      description: "発行した",
      content: {
        "application/json": {
          schema: z.object({
            token: z.string().openapi({ description: "再表示はできない" }),
            expiresAt: z.iso.datetime().openapi({ description: "有効期限" }),
          }),
        },
      },
    },
    403: errorResponse(PARSE_ERROR_CODES.OperationForbidden),
  },
});

const statusRoute = createRoute({
  method: "get",
  path: "/_sheetdb/setup/status",
  summary: "セットアップの状態",
  security,
  responses: {
    200: {
      description: "現在の状態",
      content: {
        "application/json": {
          schema: z.object({
            state: z.enum(["pending", "completed"]),
            spreadsheetId: z.string().optional(),
            completedAt: z.iso.datetime().optional().openapi({
              description: "完了日時。`completed` のときだけ返す",
            }),
          }),
        },
      },
    },
    403: errorResponse(PARSE_ERROR_CODES.OperationForbidden),
  },
});

/** CLI から呼ぶセットアップ用のルート（設計 §8.2）。マスターキー必須。 */
export const setupApi = new OpenAPIHono<ParseEnv>()
  .openapi(tokenRoute, async (c) => {
    requireMaster(c);
    const { token, expiresAt } = await issueSetupToken(
      createDb(c.env.DB),
      c.env,
    );
    c.header("Cache-Control", "no-store");
    return c.json({ token, expiresAt: expiresAt.toISOString() }, 200);
  })
  .openapi(statusRoute, async (c) => {
    requireMaster(c);
    c.header("Cache-Control", "no-store");
    return c.json(await getSetupStatus(createDb(c.env.DB), c.env), 200);
  });
