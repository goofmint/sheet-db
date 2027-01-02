import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { logsOf } from "../../test/logs.ts";
import { createApp } from "../app.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs } from "../db/schema.ts";
import { log } from "../log/index.ts";
import { resetLogSettings } from "../log/settings.ts";
import { createParseApi } from "../parse-api.ts";

const APP_ID = "dummy-app-id";
const bindings = { ...env, APPLICATION_ID: APP_ID };
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const parseApi = createParseApi();
parseApi.get("/fail", () => {
  throw new Error("dummy-detail");
});
parseApi.get("/info", (c) => {
  log("info", "internal_error");
  return c.json({});
});
const app = createApp({ parseApi });
const get = (path: string, headers: Record<string, string> = {}) =>
  app.request(
    path,
    { headers: { "X-Parse-Application-Id": APP_ID, ...headers } },
    bindings,
  );

const out = vi.spyOn(console, "log");
const error = vi.spyOn(console, "error");
beforeEach(() => {
  out.mockReturnValue();
  error.mockReturnValue();
});
afterEach(async () => {
  out.mockReset();
  error.mockReset();
  resetLogSettings();
  await createDb(env.DB).delete(configs);
});

it("Ray ID を応答のヘッダーとログの要求 ID にし、エラーの本文は変えない", async () => {
  const res = await get("/parse/fail", { "cf-ray": "8f0a1b2c3d4e5f60-NRT" });

  expect(res.status).toBe(500);
  expect(res.headers.get("X-Request-Id")).toBe("8f0a1b2c3d4e5f60-NRT");
  expect(await res.json()).toEqual({
    code: 1,
    error: "Internal server error.",
  });
  expect(logsOf(error)).toEqual([
    {
      level: "error",
      event: "internal_error",
      requestId: "8f0a1b2c3d4e5f60-NRT",
      errorName: "Error",
    },
  ]);
});

it.each([{}, { "cf-ray": "bad value\t" }])(
  "Ray ID が無いか不正なら UUID を付ける: %j",
  async (headers) => {
    const res = await get("/health", headers);

    expect(res.headers.get("X-Request-Id")).toMatch(UUID);
  },
);

it("未定義のルートの応答にも付ける", async () => {
  const res = await get("/missing");

  expect(res.status).toBe(404);
  expect(res.headers.get("X-Request-Id")).toMatch(UUID);
});

it("設定 log_level より低いログを出さない", async () => {
  await get("/parse/info");
  expect(logsOf(out)).toHaveLength(1);

  resetLogSettings();
  await setConfig(createDb(env.DB), env, "log_level", "warn");
  await get("/parse/info");
  expect(logsOf(out)).toHaveLength(1);
});
