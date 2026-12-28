import { describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import worker from "../index.ts";

describe("GET /health", () => {
  it("認証ヘッダーなしで 200 と status を返す", async () => {
    const res = await worker.request("/health");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it.each([
    ["POST", "/health"],
    ["GET", "/unknown"],
  ])("%s %s は Parse 形式の 404 を返す", async (method, path) => {
    const res = await createApp().request(path, { method });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: 119, error: "Route not found." });
  });

  it("OpenAPI ドキュメントに応答スキーマが含まれる", () => {
    const doc = createApp().getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "test", version: "0.0.0" },
    });

    expect(doc.paths?.["/health"]?.get?.responses).toHaveProperty("200");
    expect(doc.components?.schemas).toHaveProperty("HealthResponse");
  });
});
