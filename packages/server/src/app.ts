import { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv } from "./env.ts";
import {
  handleError,
  handleNotFound,
  handleValidation,
} from "./errors/index.ts";
import { requestLog } from "./middleware/request-log.ts";
import {
  createParseApi,
  DEFAULT_PARSE_BASE_PATH,
  mountParseApi,
} from "./parse-api.ts";
import { createDocs } from "./routes/docs.ts";
import { assertUnambiguousBasePath } from "./routes/batch.ts";
import { health } from "./routes/health.ts";
import { setupPages } from "./routes/setup-pages.ts";

export interface AppOptions {
  /**
   * Parse 互換 API のベースパス。`/` で始め、末尾には付けない。
   * `/classes` など、バッチの要素のパスと重なる値は使えない。
   */
  parseBasePath?: string;
  /** マウントする Parse 互換 API。テストで差し替える。 */
  parseApi?: ReturnType<typeof createParseApi>;
}

/** ルートを登録した Hono アプリを組み立てる。 */
export function createApp({
  parseBasePath = DEFAULT_PARSE_BASE_PATH,
  parseApi = createParseApi(),
}: AppOptions = {}) {
  assertUnambiguousBasePath(parseBasePath);
  // defaultHook はマウントしたルートにも引き継がれる
  const app = new OpenAPIHono<AppEnv>({ defaultHook: handleValidation });
  app.onError(handleError);
  app.notFound(handleNotFound);
  app.use(requestLog);
  app.route("/", health);
  app.route("/", setupPages);
  app.route("/", createDocs(parseApi, parseBasePath));
  mountParseApi(app, parseApi, parseBasePath);
  return app;
}
