import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { cacheContextFromHono } from "../cache/index.ts";
import { getAllConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { base64Bytes } from "../encoding/base64.ts";
import {
  errorResponse,
  fileTooLarge,
  handleValidation,
} from "../errors/index.ts";
import {
  deleteFile,
  type FileBody,
  readFileBody,
  uploadFile,
} from "../files/index.ts";
import { MASTER_KEY_SECURITY, requireMaster } from "../middleware/master.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import {
  requireSession,
  SESSION_TOKEN_SECURITY,
} from "../middleware/session.ts";

const DEFAULT_CONTENT_TYPE = "application/octet-stream";

const UploadedFileSchema = z.object({
  url: z.string().openapi({
    description: "ストレージ直結の配信 URL",
    example: "https://files.example.com/3f9a.png",
  }),
  name: z.string().openapi({
    description: "ハッシュ化したファイル名",
    example: "3f9a.png",
  }),
});

const uploadRoute = createRoute({
  method: "post",
  path: "/files/{fileName}",
  summary: "ファイルのアップロード",
  security: [{ [SESSION_TOKEN_SECURITY]: [] }, { [MASTER_KEY_SECURITY]: [] }],
  description:
    '有効なセッションかマスターキーが必要。本文はファイルの内容で、`Content-Type` がそのまま配信時の MIME タイプになる。JavaScript SDK が認証情報とともに JSON で送る Base64（`{"base64": "..."}`）も受け付ける。メタ情報（`GET /classes/_File`）を読めるのは、アップロードしたユーザーとマスターキーだけになる。',
  request: {
    params: z.object({
      fileName: z.string().openapi({
        description: "元のファイル名",
        example: "photo.png",
      }),
    }),
    body: {
      required: true,
      content: {
        // zod-openapi が検証のために本文を読むのは JSON とフォームだけで、これは読まれない
        [DEFAULT_CONTENT_TYPE]: {
          schema: z.string().openapi({ format: "binary" }),
        },
      },
    },
  },
  responses: {
    201: {
      description: "保存したファイルの URL と名前",
      headers: z.object({
        Location: z.string().openapi({
          description: "`url` と同じ配信 URL",
          example: "https://files.example.com/3f9a.png",
        }),
      }),
      content: { "application/json": { schema: UploadedFileSchema } },
    },
    400: errorResponse(111, 130, 142, 206, 209),
    403: errorResponse(119),
    413: errorResponse(129, 142),
    500: errorResponse(1),
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/files/{fileName}",
  summary: "ファイルの削除",
  security: [{ [MASTER_KEY_SECURITY]: [] }],
  description:
    "マスターキーが必要。ストレージのファイルを削除し、`_Files` の行を空欄にする。ファイルが無い場合と、削除に失敗した場合は 153 を返す。",
  request: {
    params: z.object({
      fileName: z.string().openapi({
        description: "アップロード時に返された、ハッシュ化したファイル名",
        example: "3f9a.png",
      }),
    }),
  },
  responses: {
    200: {
      description: "削除した。本文は空のオブジェクト",
      content: { "application/json": { schema: z.strictObject({}) } },
    },
    400: errorResponse(153),
    403: errorResponse(119),
    500: errorResponse(1),
  },
});

const Base64BodySchema = z.object({ base64: base64Bytes });

/** 本文と MIME タイプを取り出す。`limit` バイトを超えれば 129。 */
async function readUpload(
  c: Context<ParseEnv>,
  limit: number,
): Promise<FileBody & { contentType: string }> {
  // SDK が Base64 で送った本文にだけ設定されている
  const { contentType } = c.var.parse;
  if (contentType !== undefined) {
    const { base64: body } = Base64BodySchema.parse(await c.req.json());
    if (body.length > limit) throw fileTooLarge();
    return { body, size: body.length, contentType };
  }
  return {
    ...(await readFileBody(
      c.req.raw.body,
      c.req.header("content-length"),
      limit,
    )),
    contentType: c.req.header("content-type") || DEFAULT_CONTENT_TYPE,
  };
}

/** `/files` 配下のルート。配信はストレージ直結のため、取得のルートは持たない。 */
export const files = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
})
  .openapi(uploadRoute, async (c) => {
    const session = await requireSession(c);
    const { fileName } = c.req.valid("param");
    const db = createDb(c.env.DB);
    const config = await getAllConfig(db, c.env);
    const upload = await readUpload(c, config.max_file_size_bytes);

    const uploaded = await uploadFile(c.env, config, {
      fileName,
      ownerObjectId: session?.userObjectId,
      ...upload,
    });
    c.header("Location", uploaded.url);
    return c.json(uploaded, 201);
  })
  .openapi(deleteRoute, async (c) => {
    requireMaster(c);
    const { fileName } = c.req.valid("param");
    const ctx = cacheContextFromHono(c);
    const config = await getAllConfig(ctx.db, c.env);
    await deleteFile(ctx, c.env, config, fileName);
    return c.json({}, 200);
  });
