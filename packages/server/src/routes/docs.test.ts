import { validate } from "@readme/openapi-parser";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type AppOptions } from "../app.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { MASTER_KEY_SECURITY } from "../middleware/master.ts";
import type { ParseEnv } from "../middleware/parse.ts";
import { createParseApi } from "../parse-api.ts";
import type { buildOpenApiDocument } from "../openapi.ts";
import packageJson from "../../package.json" with { type: "json" };
import { SCALAR_CDN_URL } from "./docs.ts";

type OpenApiDocument = ReturnType<typeof buildOpenApiDocument>;

async function fetchDocument(options?: AppOptions): Promise<OpenApiDocument> {
  const res = await createApp(options).request("/openapi.json", {}, env);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("application/json");
  return res.json();
}

// D1 の内容は同じファイルのテストで共有される
afterEach(async () => {
  await env.DB.prepare("DELETE FROM configs").run();
});

describe("GET /openapi.json", () => {
  it("仕様に沿った OpenAPI 3.1 の文書を認証なしで返す", async () => {
    const document = await fetchDocument();

    expect(document.openapi).toBe("3.1.0");
    expect(document.info).toMatchObject({
      title: "SheetDB",
      version: packageJson.version,
    });
    expect(await validate(structuredClone(document) as never)).toMatchObject({
      valid: true,
    });
  });

  it("検証は、壊れた文書を不正と判定する", async () => {
    const broken = { ...(await fetchDocument()), info: undefined };
    expect(await validate(broken as never)).toMatchObject({ valid: false });
  });

  it("実装済みのルートと、認証のヘッダーを載せる", async () => {
    const { paths, components } = await fetchDocument();

    expect(Object.keys(paths ?? {})).toEqual(
      expect.arrayContaining([
        "/health",
        "/classes/{className}",
        "/classes/{className}/{objectId}",
        "/users",
        "/login",
      ]),
    );
    expect(components?.securitySchemes).toMatchObject({
      applicationId: { in: "header", name: "X-Parse-Application-Id" },
      sessionToken: { in: "header", name: "X-Parse-Session-Token" },
      masterKey: { in: "header", name: "X-Parse-Master-Key" },
      restApiKey: { in: "header", name: "X-Parse-REST-API-Key" },
    });
  });

  it("すべての操作に要約と、分類済みのタグを付ける", async () => {
    const { paths } = await fetchDocument();
    for (const [path, item] of Object.entries(paths ?? {})) {
      for (const method of ["get", "post", "put", "delete"] as const) {
        const operation = item[method];
        if (!operation) continue;
        expect(operation.summary, `${method} ${path}`).toBeTruthy();
        expect(operation.tags, `${method} ${path}`).toHaveLength(1);
        expect(operation.tags, `${method} ${path}`).not.toContain("Other");
      }
    }
  });

  it("公開のパスを除くすべての操作に、レート制限の 429 を載せる", async () => {
    const { paths } = await fetchDocument();
    for (const [path, item] of Object.entries(paths ?? {})) {
      const isPublic = /^\/(health|apps)(\/|$)/.test(path);
      for (const method of ["get", "post", "put", "delete"] as const) {
        const operation = item[method];
        if (!operation) continue;
        const response: unknown = operation.responses?.["429"];
        if (isPublic) {
          expect(response, `${method} ${path}`).toBeUndefined();
        } else {
          expect(response, `${method} ${path}`).toMatchObject({
            description: "155: Too many requests",
            headers: { "Retry-After": { schema: { example: 60 } } },
          });
        }
      }
    }
  });

  it("ルートごとに必要な認証を示す", async () => {
    const { paths } = await fetchDocument();

    expect(paths?.["/health"]?.get?.security).toEqual([]);
    expect(paths?.["/apps/{appId}/verify_email"]?.get?.security).toEqual([]);
    expect(paths?.["/users/me"]?.get?.security).toEqual([
      { applicationId: [], sessionToken: [] },
    ]);
    expect(paths?.["/classes/{className}"]?.get?.security).toEqual([
      { applicationId: [] },
      { applicationId: [], sessionToken: [] },
      { applicationId: [], masterKey: [] },
    ]);
  });

  it("require_rest_api_key が true なら、REST API キーも必須と示す", async () => {
    await setConfig(createDb(env.DB), env, "require_rest_api_key", true);
    const { paths } = await fetchDocument();

    expect(paths?.["/health"]?.get?.security).toEqual([]);
    expect(paths?.["/users/me"]?.get?.security).toEqual([
      { applicationId: [], restApiKey: [], sessionToken: [] },
    ]);
    expect(paths?.["/classes/{className}"]?.get?.security).toEqual([
      { applicationId: [], restApiKey: [] },
      { applicationId: [], restApiKey: [], sessionToken: [] },
      { applicationId: [], restApiKey: [], masterKey: [] },
    ]);
  });

  it.each(["put", "delete"] as const)(
    "%s /users/{objectId} は、セッションかマスターキーを必須と示す",
    async (method) => {
      const { paths } = await fetchDocument();
      expect(paths?.["/users/{objectId}"]?.[method]?.security).toEqual([
        { applicationId: [], sessionToken: [] },
        { applicationId: [], masterKey: [] },
      ]);
    },
  );

  it("追加したルートの指定を残し、未知のパスは Other に分類する", async () => {
    const parseApi = createParseApi();
    const responses = {
      200: {
        description: "ok",
        content: { "application/json": { schema: z.object({}) } },
      },
    };
    parseApi.route(
      "/",
      new OpenAPIHono<ParseEnv>()
        .openapi(
          createRoute({
            method: "get",
            path: "/custom",
            security: [{ [MASTER_KEY_SECURITY]: [] }],
            responses,
          }),
          (c) => c.json({}, 200),
        )
        .openapi(
          createRoute({
            method: "get",
            path: "/tagged",
            tags: ["Custom"],
            responses,
          }),
          (c) => c.json({}, 200),
        ),
    );
    const { paths } = await fetchDocument({ parseApi });

    expect(paths?.["/custom"]?.get).toMatchObject({
      tags: ["Other"],
      security: [{ applicationId: [], masterKey: [] }],
    });
    expect(paths?.["/tagged"]?.get?.tags).toEqual(["Custom"]);
  });

  it("public_url が未設定なら、ベースパスをサーバーの URL にする", async () => {
    const byDefault = await fetchDocument();
    expect(byDefault.servers).toEqual([{ url: "/parse" }]);
    expect(byDefault.paths?.["/health"]?.servers).toEqual([{ url: "/" }]);

    const custom = await fetchDocument({ parseBasePath: "/api/v1" });
    expect(custom.servers).toEqual([{ url: "/api/v1" }]);
  });

  it("public_url をサーバーの URL にする", async () => {
    await setConfig(
      createDb(env.DB),
      env,
      "public_url",
      "https://example.com/parse/",
    );
    expect((await fetchDocument()).servers).toEqual([
      { url: "https://example.com/parse" },
    ]);
  });
});

it("GET /docs は、固定したバージョンの画面を認証なしの HTML で返す", async () => {
  const res = await createApp().request("/docs", {}, env);

  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/html");
  const html = await res.text();
  expect(html).toContain('"url": "/openapi.json"');
  expect(html).toContain('"telemetry": false');
  expect(html).toContain('"hideOpenInAiLinks": true');
  expect(html).toContain(`<script src="${SCALAR_CDN_URL}"`);
  expect(SCALAR_CDN_URL).toMatch(/@\d+\.\d+\.\d+$/);
});
