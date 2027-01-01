import { env as testEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import type { Bindings } from "./env.ts";
import { createParseApi } from "./parse-api.ts";

const APP_ID = crypto.randomUUID();
const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
};
const headers = { "X-Parse-Application-Id": APP_ID };

describe("末尾の /", () => {
  const parseApi = createParseApi();
  parseApi.get("/", (c) => c.text("root"));
  parseApi.get("/echo", (c) => c.text(`list:${c.req.query("q") ?? ""}`));
  parseApi.get("/echo/:id", (c) => c.text(`item:${c.req.param("id")}`));
  const app = createApp({ parseApi });
  const get = (path: string) => app.request(`/parse${path}`, { headers }, env);

  it.each([
    ["/", "root"],
    ["/echo", "list:"],
    ["/echo/", "list:"],
    ["/echo/?q=a/", "list:a/"],
    ["/echo/x/", "item:x"],
  ])("%s は 1 つだけ取り除いて扱う", async (path, expected) => {
    const res = await get(path);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(expected);
  });

  it("2 つ以上あれば 404 のまま", async () => {
    expect((await get("/echo//")).status).toBe(404);
  });

  it("組み込みクラスの読み替えにも効く", async () => {
    const post = (path: string) =>
      app.request(`/parse${path}`, { method: "POST", headers }, env);
    const [actual, expected] = await Promise.all([
      post("/classes/_User/"),
      post("/users"),
    ]);

    const body = await actual.json();
    expect(actual.status).toBe(expected.status);
    expect(body).toEqual(await expected.json());
    // /classes に届いていれば 103 になる
    expect(body).not.toMatchObject({ code: 103 });
  });
});

describe("ベースパス配下の /health", () => {
  it("SDK の形式（POST と _method）で status: ok を返す", async () => {
    const res = await createApp().request(
      "/parse/health",
      {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ _ApplicationId: APP_ID, _method: "GET" }),
      },
      env,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("App ID が無ければ 403", async () => {
    const res = await createApp().request("/parse/health", {}, env);

    expect(res.status).toBe(403);
  });
});
