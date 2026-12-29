import { env as testEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();

const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  REST_API_KEY: crypto.randomUUID(),
  MASTER_KEY,
};

const FUNCTIONS = "Cloud Code (functions) is not supported by SheetDB";
const JOBS = "Cloud Code (jobs) is not supported by SheetDB";
const PUSH = "Push notification is not supported by SheetDB";
const INSTALLATION = "Installation is not supported by SheetDB";

const send = async (
  path: string,
  { headers, ...init }: RequestInit & { headers?: Record<string, string> } = {},
) =>
  createApp().request(
    `/parse${path}`,
    { ...init, headers: { "X-Parse-Application-Id": APP_ID, ...headers } },
    env,
  );

describe("未対応のエンドポイント", () => {
  const paths: [string, string][] = [
    ["/functions", FUNCTIONS],
    ["/functions/hello", FUNCTIONS],
    ["/functions/a/b", FUNCTIONS],
    ["/jobs", JOBS],
    ["/jobs/cleanup", JOBS],
    ["/push", PUSH],
    ["/installations", INSTALLATION],
    ["/installations/abcdefghij", INSTALLATION],
  ];
  const cases = paths.flatMap(([path, error]) =>
    ["GET", "POST", "PUT", "PATCH", "DELETE"].map(
      (method) => [method, path, error] as const,
    ),
  );

  it.each(cases)("%s %s は 119 を 400 で返す", async (method, path, error) => {
    const res = await send(path, { method });

    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({ code: 119, error });
  });

  it("マスターキー付きでも拒否する", async () => {
    const res = await send("/push", {
      method: "POST",
      headers: { "X-Parse-Master-Key": MASTER_KEY },
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: 119, error: PUSH });
  });

  it("SDK 形式の本文を受け付け、送られた値を応答に含めない", async () => {
    const secret = crypto.randomUUID();
    const res = await createApp().request(
      `/parse/functions/${secret}`,
      {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ _ApplicationId: APP_ID, secret }),
      },
      env,
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: 119, error: FUNCTIONS });
  });

  it.each([
    ["App ID", { "X-Parse-Application-Id": "wrong" }],
    ["マスターキー", { "X-Parse-Master-Key": "wrong" }],
  ])("%s が一致しなければ、先に 403 で拒否する", async (_name, headers) => {
    const res = await send("/functions/hello", { method: "POST", headers });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: 119, error: "unauthorized" });
  });

  it.each(["/unknown", "/functionsx", "/push/unknown", "/installationsx"])(
    "対象外の %s は 404 のまま",
    async (path) => {
      const res = await send(path);

      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 119 });
    },
  );

  it("OpenAPI に代表的な操作を載せる", () => {
    const { paths } = createParseApi().getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "test", version: "0" },
    });
    const operations = Object.entries(paths ?? {})
      .filter(([path]) => /^\/(functions|jobs|push|installations)/.test(path))
      .map(([path, item]) => [path, Object.keys(item).sort()]);

    expect(Object.fromEntries(operations)).toEqual({
      "/functions/{name}": ["post"],
      "/jobs/{name}": ["post"],
      "/push": ["post"],
      "/installations": ["get", "post"],
      "/installations/{objectId}": ["delete", "get", "put"],
    });
    const call = paths?.["/functions/{name}"]?.post;
    expect(call?.parameters).toMatchObject([
      { name: "name", in: "path", required: true },
    ]);
    expect(Object.keys(call?.responses ?? {})).toEqual(["400", "429"]);
  });
});
