import { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv } from "./env.ts";
import {
  handleError,
  handleNotFound,
  handleValidation,
} from "./errors/index.ts";
import { health } from "./routes/health.ts";

/** ルートを登録した Hono アプリを組み立てる。 */
export function createApp() {
  // defaultHook はマウントしたルートにも引き継がれる
  const app = new OpenAPIHono<AppEnv>({ defaultHook: handleValidation });
  app.onError(handleError);
  app.notFound(handleNotFound);
  app.route("/", health);
  return app;
}
