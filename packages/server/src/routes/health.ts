import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../env.ts";

const HealthResponseSchema = z
  .object({
    status: z.literal("ok").openapi({ example: "ok" }),
  })
  .openapi("HealthResponse");

const healthRoute = createRoute({
  method: "get",
  path: "/health",
  summary: "ヘルスチェック",
  description:
    "Worker の生存確認。認証不要で、D1 や Google API の状態は確認しない。",
  responses: {
    200: {
      description: "Worker が稼働している",
      content: { "application/json": { schema: HealthResponseSchema } },
    },
  },
});

export const health = new OpenAPIHono<AppEnv>().openapi(healthRoute, (c) =>
  c.json({ status: "ok" as const }, 200),
);
