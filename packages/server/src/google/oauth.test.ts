import { describe, expect, it, vi } from "vitest";
import { exchangeAuthorizationCode, GoogleAuthError } from "./index.ts";

const exchange = (reply: () => Promise<Response>) =>
  exchangeAuthorizationCode({
    clientId: "client-id",
    clientSecret: "dummy-secret",
    code: "dummy-code",
    redirectUri: "https://api.example.com/setup/oauth/callback",
    fetch: vi.fn<typeof fetch>(reply),
  });

describe("exchangeAuthorizationCode", () => {
  it.each([
    [
      "token_endpoint_unavailable",
      () => Promise.reject(new Error("dummy-code dummy-secret")),
    ],
    [
      "token_endpoint_unavailable",
      () => Promise.resolve(new Response(null, { status: 429 })),
    ],
    [
      "token_request_rejected",
      () => Promise.resolve(new Response("<html>", { status: 400 })),
    ],
    ["invalid_token_response", () => Promise.resolve(new Response("not json"))],
  ] as const)(
    "失敗を %s にし、認証情報を含めない (%#)",
    async (code, reply) => {
      const error = await exchange(reply).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GoogleAuthError);
      const authError = error as GoogleAuthError;
      expect(authError.code).toBe(code);
      expect(authError.message).not.toContain("dummy");
      expect(authError.cause).toBeUndefined();
    },
  );
});
