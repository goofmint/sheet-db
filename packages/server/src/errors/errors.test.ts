import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  PARSE_ERROR_CODES,
  PARSE_ERROR_MESSAGES,
  type ParseErrorCode,
} from "@sheetdb/shared";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { ConfigError } from "../config/index.ts";
import type { AppEnv } from "../env.ts";
import { GoogleAuthError } from "../google/index.ts";
import { MetadataError, validateObject } from "../schema/index.ts";
import { SheetsApiError } from "../sheets/errors.ts";
import { ValueCodecError } from "../sheets/values.ts";
import * as errors from "./index.ts";
import { ParseError } from "./index.ts";
import { StorageError } from "../storage/errors.ts";
import { logsOf } from "../../test/logs.ts";

const INTERNAL_BODY = { code: 1, error: "Internal server error." };

const logged = vi.spyOn(console, "error");
beforeEach(() => {
  logged.mockImplementation(() => {});
});
afterEach(() => {
  logged.mockReset();
});

/** ルートで `error` を投げたときのレスポンス。 */
async function respondTo(error: Error) {
  const route = new OpenAPIHono<AppEnv>();
  route.get("/fail", () => {
    throw error;
  });
  const app = createApp();
  app.route("/", route);
  const res = await app.request("/fail");
  expect(res.headers.get("content-type")).toContain("application/json");
  return { status: res.status, body: await res.json() };
}

describe("ParseError とファクトリ", () => {
  const cases: [() => ParseError, ParseErrorCode, number][] = [
    [errors.internalServerError, 1, 500],
    [errors.objectNotFound, 101, 404],
    [errors.invalidQuery, 102, 400],
    [errors.invalidClassName, 103, 400],
    [errors.invalidKeyName, 105, 400],
    [errors.invalidJson, 107, 400],
    [errors.incorrectType, 111, 400],
    [errors.operationForbidden, 119, 400],
    [errors.invalidEmailAddress, 125, 400],
    [errors.fileTooLarge, 129, 413],
    [errors.fileSaveError, 130, 400],
    [errors.sheetCreationDisabled, 141, 400],
    [errors.validationError, 142, 400],
    [errors.fileDeleteError, 153, 400],
    [errors.requestLimitExceeded, 155, 429],
    [errors.usernameMissing, 200, 400],
    [errors.passwordMissing, 201, 400],
    [errors.usernameTaken, 202, 400],
    [errors.emailTaken, 203, 400],
    [errors.emailMissing, 204, 400],
    [errors.emailNotFound, 205, 400],
    [errors.sessionMissing, 206, 400],
    [errors.invalidSessionToken, 209, 400],
    [errors.unsupportedService, 252, 400],
  ];

  it("すべてのコードにファクトリがある", () => {
    expect(cases.map(([, code]) => code)).toEqual(
      Object.values(PARSE_ERROR_CODES),
    );
  });

  it.each(cases)(
    "%o はコード %i を HTTP %i で返す",
    async (create, code, status) => {
      expect(await respondTo(create())).toEqual({
        status,
        body: { code, error: PARSE_ERROR_MESSAGES[code] },
      });
    },
  );

  it("メッセージと HTTP ステータスを上書きできる", async () => {
    expect(
      await respondTo(errors.operationForbidden("unauthorized", 403)),
    ).toEqual({ status: 403, body: { code: 119, error: "unauthorized" } });
  });
});

describe("例外の変換", () => {
  it("validateObject() のエラーは先頭のコードと全メッセージを返す", async () => {
    const result = validateObject(
      { age: "x" },
      { age: { type: "number" }, name: { required: true } },
      { mode: "create" },
    );
    if (result.ok) throw new Error("検証エラーになるはず");

    expect(await respondTo(errors.fromValidationIssues(result.errors))).toEqual(
      {
        status: 400,
        body: {
          code: 111,
          error: "age must be a valid number. name is required.",
        },
      },
    );
  });

  it("検証エラーが空なら既定の 142 にする", () => {
    expect(errors.fromValidationIssues([])).toMatchObject({
      code: 142,
      message: "Validation failed.",
    });
  });

  it.each([
    [
      z.object({ a: z.object({ b: z.number() }) }),
      { a: { b: "x" } },
      111,
      "a.b: ",
    ],
    [z.object({ a: z.string().min(2) }), { a: "x" }, 142, "a: "],
    [z.string(), 1, 111, "Invalid input"],
  ])("ZodError を変換する (%#)", async (schema, input, code, prefix) => {
    const { error } = schema.safeParse(input);
    if (!error) throw new Error("検証エラーになるはず");
    const { status, body } = await respondTo(error);

    expect(status).toBe(400);
    expect(body).toEqual({
      code,
      error: expect.stringMatching(`^${prefix}`) as string,
    });
  });

  it("ZodError のメッセージは句点を重複させずに連結する", () => {
    const { error } = z
      .object({
        a: z.string().min(2, "Too short."),
        b: z.string().min(2, "Too short"),
      })
      .safeParse({ a: "x", b: "x" });
    if (!error) throw new Error("検証エラーになるはず");

    expect(errors.fromZodError(error).message).toBe(
      "a: Too short. b: Too short.",
    );
  });

  it.each([
    [
      new MetadataError("Invalid JSON", "age"),
      142,
      'Invalid metadata for column "age": Invalid JSON',
    ],
    [new ValueCodecError("invalid JSON", "tags"), 111, "tags: invalid JSON"],
  ])("%s を自身のコードで返す", async (error, code, message) => {
    expect(await respondTo(error)).toEqual({
      status: 400,
      body: { code, error: message },
    });
  });

  it.each([
    [400, 400, 142, "Malformed request."],
    [401, 401, 119, "Operation forbidden."],
    [403, 403, 119, "Operation forbidden."],
    [404, 404, 101, "Object not found."],
    [413, 413, 142, "Malformed request."],
    [503, 500, 1, "Internal server error."],
  ] as const)(
    "HTTPException %i はメッセージを公開しない",
    async (thrown, status, code, message) => {
      expect(
        await respondTo(new HTTPException(thrown, { message: "internal" })),
      ).toEqual({ status, body: { code, error: message } });
    },
  );
});

describe("内部エラー", () => {
  it.each([
    new Error("dummy-detail"),
    new TypeError("dummy-detail"),
    new ParseError(PARSE_ERROR_CODES.InternalServerError, "dummy-detail", 400),
  ])("%o は内容をレスポンスにもログにも出さない", async (error) => {
    expect(await respondTo(error)).toEqual({
      status: 500,
      body: INTERNAL_BODY,
    });
    expect(logsOf(logged)).toEqual([
      expect.objectContaining({
        event: "internal_error",
        errorName: error.name,
      }),
    ]);
    expect(logged.mock.calls.join()).not.toContain("dummy-detail");
  });

  it.each([
    ["internal_error", new ConfigError("CONFIG_KEY is not set")],
    [
      "google_auth_error",
      new GoogleAuthError("token_request_rejected", "invalid_client", 401),
    ],
    ["sheets_api_error", new SheetsApiError("server_error", 503)],
    ["storage_error", new StorageError("not_configured", "s3_bucket")],
  ] as const)("%s はログにだけ原因を残す", async (event, error) => {
    expect(await respondTo(error)).toEqual({
      status: 500,
      body: INTERNAL_BODY,
    });
    expect(logsOf(logged)).toEqual([
      expect.objectContaining({
        event,
        errorName: error.name,
        message: error.message,
      }),
    ]);
  });

  it("クライアント起因のエラーはログに出さない", async () => {
    await respondTo(errors.invalidQuery());

    expect(logged).not.toHaveBeenCalled();
  });
});

describe("OpenAPI ルート", () => {
  function createTestApp() {
    const route = createRoute({
      method: "post",
      path: "/items",
      request: {
        body: {
          required: true,
          content: {
            "application/json": { schema: z.object({ count: z.number() }) },
          },
        },
      },
      responses: {
        200: {
          description: "ok",
          content: {
            "application/json": { schema: z.object({ count: z.number() }) },
          },
        },
        400: errors.errorResponse(111, 142),
        404: errors.errorResponse(101),
      },
    });
    const app = createApp();
    app.route(
      "/",
      new OpenAPIHono<AppEnv>().openapi(route, (c) =>
        c.json(c.req.valid("json"), 200),
      ),
    );
    return app;
  }

  const post = (body: string) =>
    createTestApp().request("/items", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });

  it("正しい入力は通す", async () => {
    const res = await post('{"count":1}');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ count: 1 });
  });

  it("マウントしたルートの入力検証エラーも Parse 形式で返す", async () => {
    const res = await post('{"count":"x"}');

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: 111,
      error: expect.stringMatching(/^count: /) as string,
    });
  });

  it("壊れた JSON は 142 を返す", async () => {
    const res = await post("{");

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: 142,
      error: "Malformed request.",
    });
  });

  it("共通スキーマを参照する", () => {
    const doc = createTestApp().getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "test", version: "0.0.0" },
    });

    expect(doc.paths?.["/items"]?.post?.responses).toMatchObject({
      400: {
        description: "111: Incorrect type. / 142: Validation failed.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ParseError" },
          },
        },
      },
      404: { description: "101: Object not found." },
    });
    expect(doc.components?.schemas?.ParseError).toMatchObject({
      type: "object",
      required: ["code", "error"],
      properties: { code: { enum: Object.values(PARSE_ERROR_CODES) } },
    });
  });
});
