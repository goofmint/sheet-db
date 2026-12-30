import { OpenAPIHono } from "@hono/zod-openapi";
import { PARSE_ERROR_CODES, PARSE_ERROR_MESSAGES } from "@sheetdb/shared";
import packageJson from "../package.json" with { type: "json" };
import type { AppEnv } from "./env.ts";
import { MASTER_KEY_SECURITY } from "./middleware/master.ts";
import { PARSE_HEADERS } from "./middleware/parse-headers.ts";
import type { ParseEnv } from "./middleware/parse.ts";
import { RATE_LIMIT_PERIOD_SECONDS } from "./middleware/rate-limit.ts";
import { SESSION_TOKEN_SECURITY } from "./middleware/session.ts";
import { health } from "./routes/health.ts";

/** App ID の OpenAPI セキュリティスキーム名。 */
export const APPLICATION_ID_SECURITY = "applicationId";
/** REST API キーの OpenAPI セキュリティスキーム名。 */
export const REST_API_KEY_SECURITY = "restApiKey";

const DESCRIPTION = `Google スプレッドシートをバックエンドにした、Parse SDK 互換の API。

- \`${PARSE_HEADERS.applicationId}\` は、\`/health\` と \`/apps/*\` を除くすべてのエンドポイントで必須。
- \`${PARSE_HEADERS.sessionToken}\` を送ると、そのユーザーの権限で実行する。
- \`${PARSE_HEADERS.masterKey}\` を送ると ACL をバイパスする。
- \`${PARSE_HEADERS.restApiKey}\` は、設定 \`require_rest_api_key\` が true のときだけ必須。`;

type SecurityRequirement = Record<string, string[]>;

/** セキュリティの指定が無いルートの既定。セッションとマスターキーは任意。 */
const DEFAULT_SECURITY: SecurityRequirement[] = [
  {},
  { [SESSION_TOKEN_SECURITY]: [] },
  { [MASTER_KEY_SECURITY]: [] },
];

/** パスの先頭の要素から決めるタグ。ここに無いパスは `Other` にまとめる。 */
const TAGS: Readonly<Record<string, string>> = {
  classes: "Objects",
  schemas: "Schemas",
  users: "Users",
  login: "Users",
  logout: "Users",
  sessions: "Users",
  requestPasswordReset: "Email",
  verificationEmailRequest: "Email",
  apps: "Email",
  roles: "Roles",
  files: "Files",
  batch: "Batch",
  _sheetdb: "System",
  health: "System",
  functions: "Unsupported",
  jobs: "Unsupported",
  push: "Unsupported",
  installations: "Unsupported",
};

const METHODS = ["get", "post", "put", "delete"] as const;

const firstSegment = (path: string) => path.split("/")[1] ?? "";

/** `parseAuth` を通らず、ヘッダーなしで呼べるパスか。 */
const isPublicPath = (path: string) =>
  ["health", "apps"].includes(firstSegment(path));

/** レート制限（設計 §4.6）の応答。`rateLimit` を通るすべてのルートで返りうる。 */
const RATE_LIMIT_RESPONSE = {
  description: `${String(PARSE_ERROR_CODES.RequestLimitExceeded)}: ${PARSE_ERROR_MESSAGES[PARSE_ERROR_CODES.RequestLimitExceeded]}`,
  headers: {
    "Retry-After": {
      description: "再試行までに待つ秒数",
      schema: { type: "integer" as const, example: RATE_LIMIT_PERIOD_SECONDS },
    },
  },
  content: {
    "application/json": { schema: { $ref: "#/components/schemas/ParseError" } },
  },
};

/** 各ルートは固有の要件だけを書くため、`parseAuth` が全ルートに課す要件を足す。 */
function securityFor(
  path: string,
  declared: SecurityRequirement[] = DEFAULT_SECURITY,
  requireRestApiKey: boolean,
): SecurityRequirement[] {
  if (isPublicPath(path)) return [];
  return declared.map((item) => ({
    [APPLICATION_ID_SECURITY]: [],
    ...(requireRestApiKey && { [REST_API_KEY_SECURITY]: [] }),
    ...item,
  }));
}

export interface OpenApiDocumentOptions {
  /** Parse 互換 API の URL、またはベースパス */
  serverUrl: string;
  /** 設定 `require_rest_api_key` */
  requireRestApiKey: boolean;
}

/**
 * 登録済みのルートから OpenAPI 3.1 の文書を作る（設計 §4.2）。
 * `parseApi` のパスはベースパスを含まないため、`servers` の `serverUrl` で補う。
 * タグとセキュリティは、ルートに指定が無ければパスから決める。
 * レート制限の 429 は、公開のパスを除く全ルートにここで足す。
 */
export function buildOpenApiDocument(
  parseApi: OpenAPIHono<ParseEnv>,
  { serverUrl, requireRestApiKey }: OpenApiDocumentOptions,
) {
  // 文書の生成だけに使い、リクエストは処理しない
  const source = new OpenAPIHono<AppEnv>();
  source.route("/", health);
  source.route("/", parseApi);
  for (const [name, header, description] of [
    [
      APPLICATION_ID_SECURITY,
      PARSE_HEADERS.applicationId,
      "アプリケーション ID。",
    ],
    [
      SESSION_TOKEN_SECURITY,
      PARSE_HEADERS.sessionToken,
      "ログインやサインアップで発行されたセッショントークン。",
    ],
    [
      REST_API_KEY_SECURITY,
      PARSE_HEADERS.restApiKey,
      "REST API キー。設定 `require_rest_api_key` が true のときだけ必須。",
    ],
  ] as const) {
    source.openAPIRegistry.registerComponent("securitySchemes", name, {
      type: "apiKey",
      in: "header",
      name: header,
      description,
    });
  }

  const document = source.getOpenAPI31Document({
    openapi: "3.1.0",
    info: {
      title: "SheetDB",
      version: packageJson.version,
      description: DESCRIPTION,
    },
    servers: [{ url: serverUrl }],
  });
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    for (const method of METHODS) {
      const operation = item[method];
      if (!operation) continue;
      operation.tags ??= [TAGS[firstSegment(path)] ?? "Other"];
      operation.security = securityFor(
        path,
        operation.security,
        requireRestApiKey,
      );
      if (!isPublicPath(path)) {
        operation.responses = {
          ...operation.responses,
          429: RATE_LIMIT_RESPONSE,
        };
      }
    }
  }
  // `/health` だけはベースパスの外にある
  const healthPath = document.paths?.["/health"];
  if (healthPath) healthPath.servers = [{ url: "/" }];
  return document;
}
