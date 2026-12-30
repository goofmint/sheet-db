import { env as workerEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs } from "../db/schema.ts";
import { errorKindOf } from "./error-kind.ts";
import {
  createGoogleTokenProvider,
  getGoogleTokenProviderFromEnv,
  GoogleAuthError,
} from "./index.ts";

const credentials = {
  clientId: "dummy-client-id",
  clientSecret: "dummy-client-secret",
  refreshToken: "dummy-refresh-token",
};

const tokenResponse = (accessToken: string, expiresIn = 3600) =>
  Response.json({ access_token: accessToken, expires_in: expiresIn });

/** 本文の途中で通信が切れる応答。 */
const brokenBody = (status: number) =>
  new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(new TypeError("dummy"));
      },
    }),
    { status },
  );

type Reply = Response | Error | Promise<Response>;

/** 応答を順に返す fetch。用意した数を超えて呼ばれたら失敗する。 */
function fakeFetch(...replies: Reply[]) {
  return vi.fn<typeof fetch>(() => {
    const reply = replies.shift();
    if (!reply) throw new Error("想定外の fetch 呼び出し");
    return reply instanceof Error
      ? Promise.reject(reply)
      : Promise.resolve(reply);
  });
}

function setup(...replies: Reply[]) {
  const clock = { ms: 1_000_000 };
  const fetchFn = fakeFetch(...replies);
  const sleep = vi.fn(() => Promise.resolve());
  const provider = createGoogleTokenProvider({
    ...credentials,
    fetch: fetchFn,
    now: () => clock.ms,
    sleep,
  });
  return { provider, fetchFn, sleep, clock };
}

async function catchAuthError(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof GoogleAuthError)) {
    throw new Error("GoogleAuthError が発生しませんでした");
  }
  return error;
}

describe("createGoogleTokenProvider", () => {
  it("refresh_token グラントで取得する", async () => {
    const { provider, fetchFn } = setup(tokenResponse("access-1"));

    expect(await provider.getAccessToken()).toBe("access-1");

    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(init?.method).toBe("POST");
    expect(Object.fromEntries(init?.body as URLSearchParams)).toEqual({
      grant_type: "refresh_token",
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      refresh_token: credentials.refreshToken,
    });
  });

  it("期限の 60 秒前まで再利用し、それ以降は再取得する", async () => {
    const { provider, fetchFn, clock } = setup(
      tokenResponse("access-1"),
      tokenResponse("access-2"),
    );
    await provider.getAccessToken();

    clock.ms += 3_540_000 - 1;
    expect(await provider.getAccessToken()).toBe("access-1");
    expect(fetchFn).toHaveBeenCalledTimes(1);

    clock.ms += 1;
    expect(await provider.getAccessToken()).toBe("access-2");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("有効期間が 60 秒以下のトークンは返すが再利用しない", async () => {
    const { provider } = setup(
      tokenResponse("access-1", 60),
      tokenResponse("access-2"),
    );

    expect(await provider.getAccessToken()).toBe("access-1");
    expect(await provider.getAccessToken()).toBe("access-2");
  });

  it("並行する呼び出しを 1 回の取得にまとめる", async () => {
    const { provider, fetchFn } = setup(tokenResponse("access-1"));

    expect(
      await Promise.all([
        provider.getAccessToken(),
        provider.getAccessToken(),
        provider.getAccessToken(),
      ]),
    ).toEqual(["access-1", "access-1", "access-1"]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("invalidate() の後は再取得する", async () => {
    const { provider } = setup(
      tokenResponse("access-1"),
      tokenResponse("access-2"),
    );
    await provider.getAccessToken();

    provider.invalidate();

    expect(await provider.getAccessToken()).toBe("access-2");
  });

  it("取得中に invalidate() されたら古い結果をキャッシュしない", async () => {
    const old = Promise.withResolvers<Response>();
    const { provider, fetchFn } = setup(old.promise, tokenResponse("access-2"));
    const first = provider.getAccessToken();

    provider.invalidate();
    expect(await provider.getAccessToken()).toBe("access-2");
    old.resolve(tokenResponse("access-1"));

    expect(await first).toBe("access-1");
    expect(await provider.getAccessToken()).toBe("access-2");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("invalid_grant は再試行せず refresh_token_revoked にする", async () => {
    const { provider, fetchFn } = setup(
      Response.json(
        {
          error: "invalid_grant",
          error_description: `revoked: ${credentials.refreshToken}`,
        },
        { status: 400 },
      ),
      tokenResponse("access-1"),
    );

    const error = await catchAuthError(provider.getAccessToken());
    expect(error.code).toBe("refresh_token_revoked");
    expect(error.googleError).toBe("invalid_grant");
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // 失敗はキャッシュしない
    expect(await provider.getAccessToken()).toBe("access-1");
  });

  it.each([
    [
      Response.json({ error: "invalid_client" }, { status: 401 }),
      "invalid_client",
    ],
    [
      Response.json({ error: credentials.clientSecret }, { status: 400 }),
      undefined,
    ],
    [new Response("<html>", { status: 404 }), undefined],
  ])(
    "その他の 4xx は token_request_rejected にする (%#)",
    async (response, googleError) => {
      const { provider, fetchFn } = setup(response);

      const error = await catchAuthError(provider.getAccessToken());

      expect(error.code).toBe("token_request_rejected");
      expect(error.googleError).toBe(googleError);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    },
  );

  it("5xx・429・通信エラーは間隔を倍にしながら再試行する", async () => {
    const { provider, sleep } = setup(
      new Response(null, { status: 500 }),
      new Response(null, { status: 429 }),
      new TypeError("network"),
      tokenResponse("access-1"),
    );

    expect(await provider.getAccessToken()).toBe("access-1");
    expect(sleep.mock.calls).toEqual([[500], [1000], [2000]]);
  });

  it("3 回再試行しても失敗すれば token_endpoint_unavailable にする", async () => {
    const { provider, fetchFn, sleep } = setup(
      ...Array.from({ length: 4 }, () => new Response(null, { status: 500 })),
    );

    const error = await catchAuthError(provider.getAccessToken());

    expect(error.code).toBe("token_endpoint_unavailable");
    expect(errorKindOf(error)).toBe("unavailable");
    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it("失敗の応答の本文が途切れても、ステータスで分類する", async () => {
    const { provider } = setup(
      ...Array.from({ length: 4 }, () => brokenBody(503)),
    );

    const error = await catchAuthError(provider.getAccessToken());

    expect(error).toMatchObject({
      code: "token_endpoint_unavailable",
      status: 503,
    });
  });

  it.each([
    new Response("not json"),
    Response.json({ expires_in: 3600 }),
    tokenResponse("access-1", 0),
  ])(
    "成功応答が不正なら invalid_token_response にする (%#)",
    async (response) => {
      const { provider } = setup(response);

      const error = await catchAuthError(provider.getAccessToken());

      expect(error.code).toBe("invalid_token_response");
    },
  );

  it("エラーに認証情報を含めない", async () => {
    const leak = Object.values(credentials).join(" ");
    const cases: Reply[][] = [
      [
        Response.json(
          { error: "invalid_grant", error_description: leak },
          { status: 400 },
        ),
      ],
      [Response.json({ error: leak }, { status: 400 })],
      [Response.json({ access_token: "", leak })],
      Array.from({ length: 4 }, () => new Error(leak)),
    ];

    for (const replies of cases) {
      const error = await catchAuthError(
        setup(...replies).provider.getAccessToken(),
      );
      const text = [error.message, error.stack, JSON.stringify(error)].join();
      for (const secret of Object.values(credentials)) {
        expect(text).not.toContain(secret);
      }
      expect(error.cause).toBeUndefined();
    }
  });

  it("既定の sleep で待ってから再試行する", async () => {
    vi.useFakeTimers();
    try {
      const provider = createGoogleTokenProvider({
        ...credentials,
        fetch: fakeFetch(
          new Response(null, { status: 503 }),
          tokenResponse("access-1"),
        ),
      });
      const token = provider.getAccessToken();
      await vi.advanceTimersByTimeAsync(500);
      expect(await token).toBe("access-1");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("getGoogleTokenProviderFromEnv", () => {
  const db = createDb(workerEnv.DB);
  // isolate 共有のキャッシュがテスト間で効かないよう、毎回別の認証情報を使う
  const newEnv = () => ({
    GOOGLE_CLIENT_ID: crypto.randomUUID(),
    GOOGLE_CLIENT_SECRET: "dummy-client-secret",
    CONFIG_ENCRYPTION_KEY: btoa(
      String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
    ),
  });

  beforeEach(async () => {
    await db.delete(configs);
  });

  it("取得済みのトークンをプロバイダー間で再利用する", async () => {
    const env = newEnv();
    await setConfig(db, env, "google_refresh_token", "dummy-refresh-1");
    const fetchFn = fakeFetch(tokenResponse("access-1"));

    for (let i = 0; i < 2; i++) {
      const provider = await getGoogleTokenProviderFromEnv(db, env, {
        fetch: fetchFn,
      });
      expect(await provider.getAccessToken()).toBe("access-1");
    }

    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("別のプロバイダーが無効化したら、取得中だった古い結果を保存しない", async () => {
    const env = newEnv();
    await setConfig(db, env, "google_refresh_token", "dummy-refresh-1");
    const old = Promise.withResolvers<Response>();
    const overrides = {
      fetch: fakeFetch(old.promise, tokenResponse("access-2")),
    };
    const a = await getGoogleTokenProviderFromEnv(db, env, overrides);
    const b = await getGoogleTokenProviderFromEnv(db, env, overrides);
    const first = a.getAccessToken();

    b.invalidate();
    expect(await b.getAccessToken()).toBe("access-2");
    old.resolve(tokenResponse("access-1"));

    expect(await first).toBe("access-1");
    expect(await a.getAccessToken()).toBe("access-2");
    expect(await b.getAccessToken()).toBe("access-2");
  });

  it("リフレッシュトークンが変わったら再取得する", async () => {
    const env = newEnv();
    const fetchFn = fakeFetch(
      tokenResponse("access-1"),
      tokenResponse("access-2"),
    );

    for (const n of [1, 2]) {
      await setConfig(db, env, "google_refresh_token", `dummy-refresh-${n}`);
      const provider = await getGoogleTokenProviderFromEnv(db, env, {
        fetch: fetchFn,
      });
      expect(await provider.getAccessToken()).toBe(`access-${n}`);
    }
  });

  it("リフレッシュトークンが未設定なら ConfigError にする", async () => {
    await expect(getGoogleTokenProviderFromEnv(db, newEnv())).rejects.toThrow(
      new ConfigError("設定 google_refresh_token が設定されていません"),
    );
  });

  it.each(["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] as const)(
    "%s が未設定なら ConfigError にする",
    async (name) => {
      await expect(
        getGoogleTokenProviderFromEnv(db, { ...newEnv(), [name]: "" }),
      ).rejects.toThrow(
        new ConfigError(`Workers Secret ${name} が設定されていません`),
      );
    },
  );
});
