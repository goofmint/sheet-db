import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { parseErrorBody } from "@sheetdb/shared";
import type { Context } from "hono";
import {
  errorResponse,
  handleValidation,
  internalServerError,
  invalidJson,
  operationForbidden,
  type ParseError,
  ParseErrorSchema,
  toParseError,
} from "../errors/index.ts";
import { logError } from "../log/index.ts";
import { withQueryParams } from "../middleware/body-transport.ts";
import {
  BASE_PATH_HEADER,
  CLIENT_IP_HEADER,
  PARSE_HEADERS,
} from "../middleware/parse-headers.ts";
import type { ParseEnv } from "../middleware/parse.ts";

/** 1 回のバッチで実行できる要素の数。 */
export const MAX_BATCH_REQUESTS = 50;

/** 要素として実行できるパス。ベースパスを除き、正規化した後の値と照合する。 */
const ROUTABLE_PATH = /^\/(?:classes|users|roles|files)(?:\/|$)/;

/**
 * ベースパスが要素のパスと重ならないことを確かめる。重なると、`/classes/users/x` の
 * ようなパスがベースパス付きか省略形かを区別できず、別のデータを操作しうる。
 */
export function assertUnambiguousBasePath(basePath: string): void {
  if (ROUTABLE_PATH.test(basePath)) {
    throw new Error(
      `parseBasePath must not start with an API path: ${basePath}`,
    );
  }
}

const BatchElementSchema = z.object({
  method: z.enum(["GET", "POST", "PUT", "DELETE"]),
  path: z.string().openapi({
    description: "実行するパス。ベースパスは省略できる",
    example: "/parse/classes/GameScore",
  }),
  body: z
    .record(z.string(), z.unknown())
    .optional()
    .openapi({
      description:
        "リクエストの本文。GET と DELETE ではクエリパラメータとして扱う",
      example: { score: 1337 },
    }),
});
type BatchElement = z.output<typeof BatchElementSchema>;

const BatchSchema = z.object({
  // 件数の超過は 142 ではなく Parse と同じ 107 にするため、ハンドラで検証する
  requests: z
    .array(BatchElementSchema)
    .openapi({ maxItems: MAX_BATCH_REQUESTS }),
  transaction: z.boolean().optional().openapi({
    description: "`true` には対応しない（119）",
  }),
});

const BatchResultSchema = z.union([
  z.object({
    success: z.unknown().openapi({
      description: "要素を単独で実行したときの応答の本文",
    }),
  }),
  z.object({ error: ParseErrorSchema }),
]);
type BatchResult = z.output<typeof BatchResultSchema>;

const batchRoute = createRoute({
  method: "post",
  path: "/batch",
  summary: "一括実行",
  description:
    "要素を順に実行し、結果を同じ順で返す。途中で失敗しても残りを続け、実行済みの書き込みは取り消さない。",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: BatchSchema } },
    },
  },
  responses: {
    200: {
      description: "要素ごとの成功または失敗",
      content: { "application/json": { schema: z.array(BatchResultSchema) } },
    },
    400: errorResponse(107, 111, 119, 142),
    403: errorResponse(119),
    415: errorResponse(142),
    500: errorResponse(1),
  },
});

/** 要素のリクエストを Parse 互換 API のルートに渡す関数。パスはベースパスを除く。 */
export type BatchDispatch = (
  request: Request,
  c: Context<ParseEnv>,
) => Response | Promise<Response>;

/** 要素の `path` を、ベースパスを除いた URL にする。実行できないパスなら 107。 */
function routableUrl(path: string, c: Context<ParseEnv>): URL {
  if (!path.startsWith("/")) {
    throw invalidJson("Batch request path must start with a slash.");
  }
  // 相対 URL として解決すると `//host/` でホストが変わるため、文字列をつなぐ
  const url = new URL(`${new URL(c.req.url).origin}${path}`);
  const basePath = c.req.header(BASE_PATH_HEADER) ?? "";
  if (url.pathname.startsWith(`${basePath}/`)) {
    url.pathname = url.pathname.slice(basePath.length);
  }
  if (/^\/batch\/?$/.test(url.pathname)) {
    throw invalidJson("Nested batch requests are not allowed.");
  }
  if (!ROUTABLE_PATH.test(url.pathname)) {
    throw invalidJson("Cannot route batch path.");
  }
  return url;
}

/** 要素を、バッチと同じ認証情報を持つ通常のリクエストにする。 */
function toRequest(
  { method, path, body = {} }: BatchElement,
  c: Context<ParseEnv>,
): Request {
  const url = routableUrl(path, c);
  const headers = new Headers();
  for (const name of [
    ...Object.values(PARSE_HEADERS),
    BASE_PATH_HEADER,
    // 要素のレート制限も、バッチの接続元で数える
    CLIENT_IP_HEADER,
  ]) {
    const value = c.req.header(name);
    if (value !== undefined) headers.set(name, value);
  }
  if (method === "GET" || method === "DELETE") {
    return new Request(withQueryParams(url, Object.entries(body)), {
      method,
      headers,
    });
  }
  headers.set("content-type", "application/json");
  return new Request(url, { method, headers, body: JSON.stringify(body) });
}

const failure = ({ code, message }: ParseError): BatchResult => ({
  error: parseErrorBody(code, message),
});

/** 応答を要素の結果にする。JSON でない応答や Parse 形式でないエラーは例外になる。 */
async function toResult(response: Response): Promise<BatchResult> {
  const text = await response.text();
  if (!response.ok) return { error: ParseErrorSchema.parse(JSON.parse(text)) };
  return { success: text === "" ? {} : (JSON.parse(text) as unknown) };
}

/** 要素を 1 件実行する。失敗しても例外を投げず、結果として返す。 */
async function run(
  element: BatchElement,
  c: Context<ParseEnv>,
  dispatch: BatchDispatch,
): Promise<BatchResult> {
  let request: Request;
  try {
    request = toRequest(element, c);
  } catch (error) {
    return failure(toParseError(error));
  }
  try {
    return await toResult(await dispatch(request, c));
  } catch (error) {
    logError("batch_element_failed", error);
    return failure(internalServerError());
  }
}

/** 一括実行のルート（設計 §4.2）を作る。 */
export function createBatch(dispatch: BatchDispatch) {
  return new OpenAPIHono<ParseEnv>({
    defaultHook: handleValidation,
  }).openapi(batchRoute, async (c) => {
    const { requests, transaction } = c.req.valid("json");
    if (transaction) {
      throw operationForbidden("Batch transactions are not supported.");
    }
    if (requests.length > MAX_BATCH_REQUESTS) {
      throw invalidJson(
        `Batch request contains ${String(requests.length)} sub-requests, which exceeds the limit of ${String(MAX_BATCH_REQUESTS)}.`,
      );
    }
    const results: BatchResult[] = [];
    // 前の要素の書き込みを後の要素から参照できるよう、順に実行する
    for (const element of requests) {
      results.push(await run(element, c, dispatch));
    }
    return c.json(results, 200);
  });
}
