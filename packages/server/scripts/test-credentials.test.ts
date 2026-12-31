import { describe, expect, it, vi } from "vitest";
import {
  codeChallengeOf,
  createTestSpreadsheet,
  parseCallback,
  randomToken,
  readClientCredentials,
} from "./test-credentials.ts";

describe("PKCE", () => {
  it("RFC 7636 の例と同じ code_challenge になる", async () => {
    expect(
      await codeChallengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    ).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("code_verifier の形式を満たす、毎回異なる文字列を作る", () => {
    const token = randomToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(token);
  });
});

describe("readClientCredentials", () => {
  const env = { GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "dummy" };

  it("環境変数からクライアントの情報を読む", () => {
    expect(readClientCredentials(env)).toEqual({
      clientId: "client",
      clientSecret: "dummy",
    });
  });

  it.each([{ GOOGLE_CLIENT_ID: "" }, { GOOGLE_CLIENT_ID: undefined }])(
    "無いか空なら、入力値を含めずにエラーにする (%#)",
    (override) => {
      const read = () => readClientCredentials({ ...env, ...override });
      expect(read).toThrow("GOOGLE_CLIENT_ID");
      expect(read).not.toThrow("dummy");
    },
  );
});

describe("parseCallback", () => {
  const parse = (url: string) =>
    parseCallback(url, "http://localhost:8765/callback", "s1");

  it("認可コードを取り出す", () => {
    expect(parse("/callback?state=s1&code=abc")).toEqual({
      type: "code",
      code: "abc",
    });
  });

  it.each([
    "/favicon.ico",
    "/callback?code=abc",
    "/callback?state=x&code=abc",
    "//",
  ])("無関係な要求 %s は無視する", (url) => {
    expect(parse(url)).toEqual({ type: "ignored" });
  });

  it.each([
    ["error=access_denied", "access_denied"],
    ["error=%1B%5B31m", "unknown_error"],
    ["", "unknown_error"],
  ])("拒否された応答（%s）は %s とする", (query, error) => {
    expect(parse(`/callback?state=s1&${query}`)).toEqual({
      type: "denied",
      error,
    });
  });
});

describe("createTestSpreadsheet", () => {
  const create = (response: Response) => {
    const fetchFn = vi.fn<typeof fetch>(() => Promise.resolve(response));
    return { fetchFn, result: createTestSpreadsheet("dummy-token", fetchFn) };
  };

  it("sheetdb-test という名前で作り、ID を返す", async () => {
    const { fetchFn, result } = create(
      Response.json({ spreadsheetId: "new-id" }),
    );
    expect(await result).toBe("new-id");
    const init = fetchFn.mock.calls[0]?.[1];
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer dummy-token",
    );
    expect(JSON.parse(init?.body as string)).toEqual({
      properties: { title: "sheetdb-test" },
    });
  });

  it("失敗したら、応答の本文を含めずにエラーにする", async () => {
    const error: unknown = await create(
      new Response("dummy-body", { status: 403 }),
    ).result.catch((e: unknown) => e);
    expect(String(error)).toContain("HTTP 403");
    expect(String(error)).not.toContain("dummy");
  });

  it.each(["not json", "{}"])(
    "成功応答が不正（%s）ならエラーにする",
    async (body) => {
      await expect(create(new Response(body)).result).rejects.toThrow("解釈");
    },
  );
});
