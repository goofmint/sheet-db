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
  // SDK は `/installations` ではなく `/classes/_Installation` を呼ぶ
  unsupportedClass("Installation", "_Installation"),
  unsupportedClass("Session query", "_Session"),
  unsupportedClass("Push status", "_PushStatus"),
  unsupportedClass("Job status", "_JobStatus"),
  {
    name: "Aggregate",
    pattern: "/aggregate/*",
    operations: [{ path: "/aggregate/{className}", methods: ["get"] }],
  },
  {
    name: "Cloud Code (jobs)",
    pattern: "/cloud_code/*",
    operations: [{ path: "/cloud_code/jobs/data", methods: ["get"] }],
  },
  {
    name: "Cloud Code (hooks)",
    pattern: "/hooks/*",
    operations: [
      { path: "/hooks/functions", methods: ["get", "post"] },
      { path: "/hooks/triggers", methods: ["get", "post"] },
    ],
  },
  {
    name: "Config",
    pattern: "/config",
    operations: [{ path: "/config", methods: ["get", "put"] }],
  },
  {
    name: "Analytics",
    pattern: "/events/*",
    operations: [{ path: "/events/{name}", methods: ["post"] }],
  },
  {
    name: "Schema purge",
    pattern: "/purge/*",
    operations: [{ path: "/purge/{className}", methods: ["delete"] }],
  },
  {
    name: "Login as another user",
    pattern: "/loginAs",
    operations: [{ path: "/loginAs", methods: ["post"] }],
  },
  {
    name: "Password verification",
    pattern: "/verifyPassword",
    operations: [{ path: "/verifyPassword", methods: ["get"] }],
  },
  {
    name: "Session upgrade",
    pattern: "/upgradeToRevocableSession",
    operations: [{ path: "/upgradeToRevocableSession", methods: ["post"] }],
  },
];

/** SDK が `/classes` 経由で使う、対応していないシステムクラス。 */
function unsupportedClass(name: string, className: string): UnsupportedFeature {
  const path = `/classes/${className}`;
  return {
    name,
    pattern: `${path}/*`,
    operations: [
      { path, methods: ["get", "post"] },
      { path: `${path}/{objectId}`, methods: ["get", "put", "delete"] },
    ],
  };
}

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
          tags: ["Unsupported"],
          summary: `未対応: ${name}`,
          description: "対応していないため 119 を返す。",
          request: { params: pathParams(path) },
          responses: { 400: errorResponse(119) },
        }),
      );
    }
  }
}
