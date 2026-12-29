import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { sheetsClientFromEnv } from "../cache/index.ts";
import { createDb } from "../db/index.ts";
import {
  errorResponse,
  handleValidation,
  operationForbidden,
} from "../errors/index.ts";
import { MASTER_KEY_SECURITY, requireMaster } from "../middleware/master.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { getSchema, listSchemas, PARSE_FIELD_TYPES } from "../schemas/index.ts";

const FieldSchema = z
  .strictObject({
    type: z.enum(PARSE_FIELD_TYPES).optional().openapi({
      description: "Parse の型名。型の指定が無いカラムでは省略する",
    }),
    required: z.literal(true).optional().openapi({
      description: "作成時に必須か。必須のときだけ付ける",
    }),
    defaultValue: z.unknown().optional().openapi({
      description: "作成時に値が無ければ適用する値（Parse の JSON 形式）",
    }),
  })
  .openapi("SchemaField");

const ClassSchema = z
  .strictObject({
    className: z.string().openapi({ example: "GameScore" }),
    fields: z.record(z.string(), FieldSchema).openapi({
      example: {
        objectId: { type: "String" },
        createdAt: { type: "Date" },
        updatedAt: { type: "Date" },
        ACL: { type: "ACL" },
        score: { type: "Number", required: true, defaultValue: 0 },
      },
    }),
  })
  .openapi("ClassSchema");

const ParamsSchema = z.object({
  className: z.string().openapi({ example: "GameScore" }),
});

const listRoute = createRoute({
  method: "get",
  path: "/schemas",
  summary: "スキーマの一覧",
  description:
    "`_User`、`_Role` と、利用者が作成したクラスのスキーマを返す。キャッシュは使わず、シートの 1〜2 行目を読む。",
  security: [{ [MASTER_KEY_SECURITY]: [] }],
  responses: {
    200: {
      description: "全クラスのスキーマ",
      content: {
        "application/json": {
          schema: z.strictObject({ results: z.array(ClassSchema) }),
        },
      },
    },
    400: errorResponse(142),
    403: errorResponse(119),
    429: errorResponse(155),
    500: errorResponse(1),
  },
});

const getRoute = createRoute({
  method: "get",
  path: "/schemas/{className}",
  summary: "クラスのスキーマ",
  description: "キャッシュは使わず、シートの 1〜2 行目を読む。",
  security: [{ [MASTER_KEY_SECURITY]: [] }],
  request: {
    params: ParamsSchema,
  },
  responses: {
    200: {
      description: "クラスのスキーマ",
      content: { "application/json": { schema: ClassSchema } },
    },
    400: errorResponse(103, 142),
    403: errorResponse(119),
    404: errorResponse(101),
    429: errorResponse(155),
    500: errorResponse(1),
  },
});

/** `/schemas` 配下のルート。すべてマスターキー必須（設計 §4.2）。 */
export const schemas = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
})
  .openapi(listRoute, async (c) => {
    requireMaster(c);
    const client = await sheetsClientFromEnv(createDb(c.env.DB), c.env);
    return c.json({ results: await listSchemas(client) }, 200);
  })
  .openapi(getRoute, async (c) => {
    requireMaster(c);
    const { className } = c.req.valid("param");
    const client = await sheetsClientFromEnv(createDb(c.env.DB), c.env);
    return c.json(await getSchema(client, className), 200);
  });

for (const method of ["post", "put", "delete"] as const) {
  const route = createRoute({
    method,
    path: "/schemas/{className}",
    summary: "未対応: スキーマの変更",
    description: "常に 119 を返す。スキーマはシート上で変更する。",
    security: [{ [MASTER_KEY_SECURITY]: [] }],
    request: { params: ParamsSchema },
    responses: { 400: errorResponse(119), 403: errorResponse(119) },
  });
  schemas.openapi(route, (c) => {
    requireMaster(c);
    throw operationForbidden("Schema modification is not supported.");
  });
}
