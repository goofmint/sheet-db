import {
  createRoute,
  OpenAPIHono,
  z,
  type RouteConfig,
} from "@hono/zod-openapi";
import {
  errorResponse,
  handleValidation,
  operationForbidden,
} from "../errors/index.ts";
import type { ParseEnv } from "../middleware/parse.ts";

type Method = RouteConfig["method"];

interface UnsupportedFeature {
  /** エラーメッセージに入れる機能名。リクエストの内容は含めない。 */
  name: string;
  /** すべてのメソッドを拒否するパス。`/x/*` は `/x` にも一致する。 */
  pattern: string;
  /** OpenAPI に載せる、Parse REST API での代表的な操作。 */
  operations: { path: string; methods: Method[] }[];
}

const UNSUPPORTED_FEATURES: UnsupportedFeature[] = [
  {
    name: "Cloud Code (functions)",
    pattern: "/functions/*",
    operations: [{ path: "/functions/{name}", methods: ["post"] }],
  },
  {
    name: "Cloud Code (jobs)",
    pattern: "/jobs/*",
    operations: [{ path: "/jobs/{name}", methods: ["post"] }],
  },
  {
    name: "Push notification",
    pattern: "/push",
    operations: [{ path: "/push", methods: ["post"] }],
  },
  {
    name: "Installation",
    pattern: "/installations/*",
    operations: [
      { path: "/installations", methods: ["get", "post"] },
      { path: "/installations/{objectId}", methods: ["get", "put", "delete"] },
    ],
  },
];

/** `{name}` 形式のパスパラメータのスキーマ。無ければ `undefined`。 */
function pathParams(path: string) {
  const name = /\{(\w+)\}/.exec(path)?.[1];
  return name === undefined ? undefined : z.object({ [name]: z.string() });
}

/**
 * 未対応の Parse エンドポイント（設計 §4.2）。
 * 未定義のルート（404）と区別できるよう、119 を 400 で返す。
 */
export const unsupported = new OpenAPIHono<ParseEnv>({
  defaultHook: handleValidation,
});

for (const { name, pattern, operations } of UNSUPPORTED_FEATURES) {
  const message = `${name} is not supported by SheetDB`;
  unsupported.all(pattern, () => {
    throw operationForbidden(message);
  });
  // すべてのメソッドと下位のパスは OpenAPI で表せないため、定義だけを登録する
  for (const { path, methods } of operations) {
    for (const method of methods) {
      unsupported.openAPIRegistry.registerPath(
        createRoute({
          method,
          path,
          summary: `未対応: ${name}`,
          description: "常に 119 を返す（レート制限の超過時を除く）。",
          request: { params: pathParams(path) },
          responses: { 400: errorResponse(119), 429: errorResponse(155) },
        }),
      );
    }
  }
}
