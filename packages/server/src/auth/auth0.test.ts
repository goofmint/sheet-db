import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuth0Signer } from "../../test/auth0-tokens.ts";
import { type JwksCache, verifyAuth0IdToken } from "./auth0.ts";

const DOMAIN = "tenant.example.com";
const CLIENT_ID = "client-id";
const NOW = 1_800_000_000;
const JWKS_URL = `https://${DOMAIN}/.well-known/jwks.json`;

type Signer = Awaited<ReturnType<typeof createAuth0Signer>>;
let signer: Signer;
let rotated: Signer;

const claims = {
  iss: `https://${DOMAIN}/`,
  sub: "auth0|user",
  aud: CLIENT_ID,
  iat: NOW,
  exp: NOW + 3600,
};

/** 時刻と JWKS を差し替えられる検証器を作る。 */
function setup(keys: unknown[] = [signer.jwk]) {
  const state = { now: NOW * 1000, jwks: { keys } as unknown };
  const cache: JwksCache = {};
  const fetchJwks = vi.fn<(url: string) => Promise<unknown>>(() =>
    Promise.resolve(state.jwks),
  );
  const verify = (token: string, domain = DOMAIN) =>
    verifyAuth0IdToken(token, {
      domain,
      clientId: CLIENT_ID,
      fetchJwks,
      now: () => state.now,
      cache,
    });
  return { state, fetchJwks, verify };
}

const INVALID = {
  code: 101,
  message: "Auth0 auth is invalid for this user.",
};

beforeAll(async () => {
  signer = await createAuth0Signer("key-1");
  rotated = await createAuth0Signer("key-2");
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("verifyAuth0IdToken", () => {
  it("正しいトークンからユーザー情報を取り出す", async () => {
    const { verify, fetchJwks } = setup();
    const token = await signer.sign({
      ...claims,
      email: "a@example.com",
      email_verified: true,
      name: "Alice",
    });

    expect(await verify(token)).toEqual({
      sub: "auth0|user",
      email: "a@example.com",
      emailVerified: true,
      name: "Alice",
    });
    expect(fetchJwks).toHaveBeenCalledWith(JWKS_URL);
  });

  it.each([
    ["この client を含む複数の aud", { aud: ["x", CLIENT_ID], azp: CLIENT_ID }],
    ["60 秒以内の期限切れ", { exp: NOW - 59 }],
    ["60 秒以内の未来の iat と nbf", { iat: NOW + 60, nbf: NOW + 60 }],
    ["使わない形の任意クレーム", { email: null, email_verified: "true" }],
  ])("%s は受け付ける", async (_, extra) => {
    const { verify } = setup();

    expect(
      await verify(await signer.sign({ ...claims, ...extra })),
    ).toMatchObject({ sub: "auth0|user" });
  });

  it.each([
    ["異なる iss", { iss: "https://other.example.com/" }],
    ["末尾のスラッシュが無い iss", { iss: `https://${DOMAIN}` }],
    ["異なる aud", { aud: "other" }],
    ["この client を含まない aud の配列", { aud: ["other"] }],
    ["azp の無い複数の aud", { aud: ["other", CLIENT_ID] }],
    ["異なる azp", { azp: "other" }],
    ["期限切れ", { exp: NOW - 60 }],
    ["未来の iat", { iat: NOW + 61 }],
    ["未来の nbf", { nbf: NOW + 61 }],
    ["exp が無い", { exp: undefined }],
    ["iat が無い", { iat: undefined }],
    ["sub が無い", { sub: undefined }],
    ["空の sub", { sub: "" }],
  ])("%s は公開鍵を取得せずに 101", async (_, extra) => {
    const { verify, fetchJwks } = setup();

    await expect(
      verify(await signer.sign({ ...claims, ...extra })),
    ).rejects.toMatchObject(INVALID);
    expect(fetchJwks).not.toHaveBeenCalled();
  });

  it.each([{ alg: "none" }, { alg: "HS256" }, { kid: undefined }])(
    "ヘッダーが %j なら 101",
    async (header) => {
      const { verify } = setup();

      await expect(
        verify(await signer.sign(claims, header)),
      ).rejects.toMatchObject(INVALID);
    },
  );

  it("別の鍵の署名と、改ざんされた内容は 101", async () => {
    const { verify } = setup();
    const forged = await rotated.sign(claims, { kid: "key-1" });
    const [header, , signature] = (await signer.sign(claims)).split(".");
    const [, payload] = (
      await signer.sign({ ...claims, sub: "auth0|victim" })
    ).split(".");

    await expect(verify(forged)).rejects.toMatchObject(INVALID);
    await expect(
      verify([header, payload, signature].join(".")),
    ).rejects.toMatchObject(INVALID);
  });

  it("JWT の形でない値は 101", async () => {
    const { verify } = setup();
    const token = await signer.sign(claims);
    const [header, payload] = token.split(".");

    for (const value of [
      "",
      "a.b.c",
      "e30.e30.AAAA",
      `${token}.x`,
      `${header}.${payload}`,
      `${header}.${payload}.A`,
      `${header}.${payload}.?`,
    ]) {
      await expect(verify(value)).rejects.toMatchObject(INVALID);
    }
  });

  it("公開鍵を 1 時間再利用し、過ぎたら取得し直す", async () => {
    const { verify, fetchJwks, state } = setup();
    const token = await signer.sign({ ...claims, exp: NOW + 86400 });

    await verify(token);
    state.now += 3_599_999;
    await verify(token);
    expect(fetchJwks).toHaveBeenCalledTimes(1);
    state.now += 1;
    await verify(token);
    expect(fetchJwks).toHaveBeenCalledTimes(2);
  });

  it("未知の kid なら、30 秒以上の間隔を空けて 1 回だけ取得し直す", async () => {
    const { verify, fetchJwks, state } = setup();
    await verify(await signer.sign(claims));
    const token = await rotated.sign(claims);

    await expect(verify(token)).rejects.toMatchObject(INVALID);
    expect(fetchJwks).toHaveBeenCalledTimes(1);

    state.now += 30_000;
    await expect(verify(token)).rejects.toMatchObject(INVALID);
    expect(fetchJwks).toHaveBeenCalledTimes(2);

    state.now += 30_000;
    state.jwks = { keys: [rotated.jwk] };
    expect(await verify(token)).toMatchObject({ sub: "auth0|user" });
    expect(fetchJwks).toHaveBeenCalledTimes(3);
  });

  it("未知の kid による再取得に失敗しても、間隔を空け、既存の鍵は使い続ける", async () => {
    const { verify, fetchJwks, state } = setup();
    await verify(await signer.sign(claims));
    const token = await rotated.sign(claims);

    state.now += 30_000;
    fetchJwks.mockRejectedValueOnce(new Error("network"));
    await expect(verify(token)).rejects.toMatchObject({
      name: "Auth0JwksError",
    });
    await expect(verify(token)).rejects.toMatchObject(INVALID);
    expect(await verify(await signer.sign(claims))).toMatchObject({
      sub: "auth0|user",
    });
    expect(fetchJwks).toHaveBeenCalledTimes(2);
  });

  it("ドメインが変われば、以前の鍵を使わない", async () => {
    const { verify, fetchJwks } = setup();
    await verify(await signer.sign(claims));

    const domain = "other.example.com";
    await verify(
      await signer.sign({ ...claims, iss: `https://${domain}/` }),
      domain,
    );
    expect(fetchJwks).toHaveBeenLastCalledWith(
      `https://${domain}/.well-known/jwks.json`,
    );
  });

  it("使えない種類の鍵は無視する", async () => {
    const { verify } = setup([
      { ...signer.jwk, use: "enc" },
      { ...signer.jwk, alg: "RS512" },
      { kty: "EC", kid: "key-1" },
      null,
    ]);

    await expect(verify(await signer.sign(claims))).rejects.toMatchObject(
      INVALID,
    );
  });

  it("JWKS を取得できないか不正なら Auth0JwksError にし、キャッシュしない", async () => {
    const { verify, fetchJwks, state } = setup();
    const token = await signer.sign(claims);
    const name = "Auth0JwksError";

    fetchJwks.mockRejectedValueOnce(new Error("network"));
    await expect(verify(token)).rejects.toMatchObject({ name });
    state.jwks = { message: "error" };
    await expect(verify(token)).rejects.toMatchObject({ name });
    state.jwks = { keys: [signer.jwk] };
    expect(await verify(token)).toMatchObject({ sub: "auth0|user" });
  });

  it("公開鍵として読み込めない JWK は Auth0JwksError", async () => {
    const { verify } = setup([{ ...signer.jwk, n: "?" }]);

    await expect(verify(await signer.sign(claims))).rejects.toMatchObject({
      name: "Auth0JwksError",
    });
  });

  it.each(["https://tenant.example.com", "tenant.example.com/path"])(
    "ホスト名でないドメイン %s は ConfigError",
    async (domain) => {
      const { verify } = setup();

      await expect(
        verify(await signer.sign(claims), domain),
      ).rejects.toMatchObject({ name: "ConfigError" });
    },
  );
});

describe("既定の JWKS の取得", () => {
  const verify = async (domain: string) =>
    verifyAuth0IdToken(
      await signer.sign({ ...claims, iss: `https://${domain}/` }),
      { domain, clientId: CLIENT_ID, now: () => NOW * 1000 },
    );

  it("リダイレクトに従わずに取得し、isolate 内で共有する", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ keys: [signer.jwk] }));

    await verify("shared.example.com");
    await verify("shared.example.com");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://shared.example.com/.well-known/jwks.json",
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("成功以外の応答は Auth0JwksError", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("not found", { status: 404 }),
    );

    await expect(verify("missing.example.com")).rejects.toMatchObject({
      name: "Auth0JwksError",
    });
  });
});
