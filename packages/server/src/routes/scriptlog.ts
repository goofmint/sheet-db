import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { LOG_LEVELS } from "@sheetdb/shared";
import { createDb } from "../db/index.ts";
import { errorResponse, fromZodError, invalidJson } from "../errors/index.ts";
import { listLogs } from "../log/store.ts";
import { MASTER_KEY_SECURITY, masterOnly } from "../middleware/master.ts";
import type { ParseEnv } from "../middleware/parse.ts";

const DEFAULT_SIZE = 100;
const MAX_SIZE = 1000;

const sizeSchema = (description: string) =>
  z
    .string()
    .regex(/^\d+$/, "Must be an integer")
    .transform(Number)
    .pipe(z.int().min(1).max(MAX_SIZE))
    .optional()
    .openapi({
      type: "integer",
      minimum: 1,
      maximum: MAX_SIZE,
      description,
    });

/** タイムゾーンの無い日時は、解釈が環境に依存するため受け付けない。 */
const dateSchema = (description: string) =>
  z.iso
    .datetime({ offset: true })
    .transform((value) => Date.parse(value))
    .optional()
    .openapi({
      type: "string",
      format: "date-time",
      description,
      example: "2027-01-02T00:00:00.000Z",
    });

const scriptlogRoute = createRoute({
  method: "get",
  path: "/scriptlog",
  summary: "サーバーのログ",
  description:
    "D1 に保存したログを返す。Parse Dashboard の Logs 画面が使う。秘匿情報はマスク済み。",
  security: [{ [MASTER_KEY_SECURITY]: [] }],
  request: {
    query: z.object({
      level: z.enum(["info", "error"]).optional().openapi({
        description:
          "`info` はすべて、`error` は `warn` と `error`（既定 `info`）",
      }),
      size: sizeSchema(`返す件数（既定 ${String(DEFAULT_SIZE)}）`),
      n: sizeSchema(
        "`size` の別名。両方あればこちらを使う（Parse Server 準拠）",
      ),
      from: dateSchema("この日時以降のログに絞る"),
      until: dateSchema("この日時以前のログに絞る"),
      order: z.enum(["asc", "desc"]).optional().openapi({
        description: "日時の順。既定は新しい順の `desc`",
      }),
    }),
  },
  responses: {
    200: {
      description: "ログ。イベントに応じた項目（設計 §10.1）が加わる",
      content: {
        "application/json": {
          schema: z.array(
            z.looseObject({
              timestamp: z.iso.datetime(),
              level: z.enum(LOG_LEVELS),
              message: z.string().openapi({
                description: "イベント名",
                example: "sheets_api_error",
              }),
              requestId: z.string().optional(),
              errorMessage: z.string().optional().openapi({
                description: "例外のメッセージ。ログの項目 `message` に当たる",
              }),
            }),
          ),
        },
      },
    },
    400: errorResponse(107),
    403: errorResponse(119),
    500: errorResponse(1),
  },
});

/** 保存したログを読む、Parse Server 互換のルート（設計 §10.5）。 */
export const scriptlog = new OpenAPIHono<ParseEnv>({
  defaultHook: (result) => {
    if (!result.success) throw invalidJson(fromZodError(result.error).message);
  },
});

scriptlog.use("/scriptlog", masterOnly);

scriptlog.openapi(scriptlogRoute, async (c) => {
  const { level, size, n, from, until, order } = c.req.valid("query");
  const rows = await listLogs(createDb(c.env.DB), {
    levels: level === "error" ? ["warn", "error"] : undefined,
    from,
    until,
    order: order ?? "desc",
    limit: n ?? size ?? DEFAULT_SIZE,
  });
  return c.json(
    rows.map(({ ts, level, event, requestId, fields }) => {
      // `message` はイベント名に使うため、例外のメッセージは別名にする
      const { message: errorMessage, ...rest } = fields;
      return {
        ...rest,
        ...(typeof errorMessage === "string" && { errorMessage }),
        timestamp: new Date(ts).toISOString(),
        level,
        message: event,
        ...(requestId !== null && { requestId }),
      };
    }),
    200,
  );
});
