import { describe, expect, it, vi } from "vitest";
import {
  buildAuthorizationUrl,
  DRIVE_FILE_SCOPE,
  exchangeAuthorizationCode,
  GoogleAuthError,
} from "./index.ts";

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

describe("PKCE", () => {
  const redirectUri = "http://localhost:8765/callback";

  it("code_challenge を指定したときだけ、同意画面の URL に含める", () => {
    const options = { clientId: "client-id", redirectUri, state: "state" };
    const plain = new URL(buildAuthorizationUrl(options)).searchParams;
    expect(plain.has("code_challenge")).toBe(false);
    expect(plain.has("code_challenge_method")).toBe(false);

    const pkce = new URL(
      buildAuthorizationUrl({ ...options, codeChallenge: "challenge" }),
    ).searchParams;
    expect(pkce.get("code_challenge")).toBe("challenge");
    expect(pkce.get("code_challenge_method")).toBe("S256");
    expect(pkce.get("scope")).toBe(DRIVE_FILE_SCOPE);
  });

  it.each([undefined, "verifier"])(
    "code_verifier（%s）を、指定したときだけ送る",
    async (codeVerifier) => {
      const fetchFn = vi.fn<typeof fetch>(() =>
        Promise.resolve(
          Response.json({
            scope: DRIVE_FILE_SCOPE,
            refresh_token: "dummy-refresh",
          }),
        ),
      );
      await exchangeAuthorizationCode({
        clientId: "client-id",
        clientSecret: "dummy-secret",
        code: "dummy-code",
        redirectUri,
        ...(codeVerifier !== undefined && { codeVerifier }),
        fetch: fetchFn,
      });
      const body = fetchFn.mock.calls[0]?.[1]?.body as URLSearchParams;
      expect(body.get("code_verifier")).toBe(codeVerifier ?? null);
    },
  );
});
