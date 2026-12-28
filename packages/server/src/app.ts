import { OpenAPIHono } from "@hono/zod-openapi";
import type { AppEnv } from "./env.ts";
import { health } from "./routes/health.ts";

/** ルートを登録した Hono アプリを組み立てる。 */
export function createApp() {
  const app = new OpenAPIHono<AppEnv>();
  app.route("/", health);
  return app;
}
