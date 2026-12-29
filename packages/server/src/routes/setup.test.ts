import { env as testEnv } from "cloudflare:workers";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { getConfig, setConfig, updateConfigs } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs } from "../db/schema.ts";
import type { Bindings } from "../env.ts";
import { issueSetupToken } from "../setup/index.ts";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  MASTER_KEY,
};
const db = createDb(testEnv.DB);
const app = createApp();

const call = (method: string, path: string, master = true) =>
  app.request(
    `/parse/_sheetdb/setup/${path}`,
    {
      method,
      headers: {
        "X-Parse-Application-Id": APP_ID,
        ...(master && { "X-Parse-Master-Key": MASTER_KEY }),
      },
    },
    env,
  );
const open = (path: string, bindings = env) => app.request(path, {}, bindings);
const issue = async () =>
  (await call("POST", "token")).json<{ token: string; expiresAt: string }>();

beforeEach(async () => {
  await db.delete(configs);
});

describe("POST /_sheetdb/setup/token", () => {
  it("30 分有効なトークンを返し、D1 にはハッシュだけを保存する", async () => {
    const before = Date.now();
    const res = await call("POST", "token");

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { token, expiresAt } = await res.json<{
      token: string;
      expiresAt: string;
    }>();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt).toBe(new Date(expiresAt).toISOString());
    const ttl = Date.parse(expiresAt) - before;
    expect(ttl).toBeGreaterThan(1_798_000);
    expect(ttl).toBeLessThan(1_830_000);
    expect(JSON.stringify(await db.select().from(configs))).not.toContain(
      token,
    );
  });

  it("再発行すると、以前のトークンは使えない", async () => {
    const first = await issue();
    const second = await issue();

    expect((await open(`/setup?token=${first.token}`)).status).toBe(410);
    expect((await open(`/setup?token=${second.token}`)).status).toBe(200);
  });

  it("マスターキーが無ければ 119 で拒否し、発行しない", async () => {
    const res = await call("POST", "token", false);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 119 });
    expect(await getConfig(db, env, "setup_token_hash")).toBeUndefined();
  });
});

describe("GET /_sheetdb/setup/status", () => {
  const status = async () => (await call("GET", "status")).json();

  it("トークンが残っている間は pending、完了後は completed を返す", async () => {
    expect(await status()).toEqual({ state: "pending" });

    await issue();
    await setConfig(db, env, "spreadsheet_id", "sheet-1");
    await setConfig(db, env, "setup_completed_at", 1_798_000_000);
    expect(await status()).toEqual({
      state: "pending",
      spreadsheetId: "sheet-1",
    });

    await updateConfigs(db, env, {
      remove: ["setup_token_hash", "setup_token_expires_at"],
    });
    expect(await status()).toEqual({
      state: "completed",
      spreadsheetId: "sheet-1",
      completedAt: new Date(1_798_000_000_000).toISOString(),
    });
  });

  it("マスターキーが無ければ 119 で拒否する", async () => {
    const res = await call("GET", "status", false);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 119 });
  });
});

describe("GET /setup", () => {
  it("有効なトークンなら、手順とログインのリンクを表示する", async () => {
    const { token } = await issue();
    const res = await open(`/setup?token=${token}`);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    const html = await res.text();
    expect(html).toContain("Google でログイン");
    expect(html).toContain(`href="/setup/oauth/start?token=${token}"`);
    // 表示だけではトークンを消費しない
    expect((await open(`/setup?token=${token}`)).status).toBe(200);
  });

  it.each(["", "?token=", "?token=wrong"])(
    "不正なトークンは 410 の HTML にする (%j)",
    async (query) => {
      await issue();
      for (const path of ["/setup", "/setup/oauth/start"]) {
        const res = await open(path + query);
        expect(res.status).toBe(410);
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(res.headers.get("cache-control")).toBe("no-store");
      }
    },
  );

  it("トークンが未発行か期限切れなら 410 にする", async () => {
    expect((await open("/setup?token=any")).status).toBe(410);

    const { token } = await issueSetupToken(db, env, {
      now: () => new Date(Date.now() - 1_800_000),
    });
    expect((await open(`/setup?token=${token}`)).status).toBe(410);
  });

  it("内部エラーは、詳細を含まない HTML にする", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const DB = {
        prepare: () => {
          throw new Error("dummy-detail");
        },
      } as unknown as D1Database;
      const res = await open("/setup?token=any", { ...env, DB });

      expect(res.status).toBe(500);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).not.toContain("dummy-detail");
      expect(JSON.stringify(log.mock.calls)).not.toContain("dummy-detail");
    } finally {
      log.mockRestore();
    }
  });
});

describe("レート制限", () => {
  const limited = () => {
    const limit = vi.fn<RateLimit["limit"]>(() =>
      Promise.resolve({ success: false }),
    );
    return { limit, bindings: { ...env, RATE_LIMITER: { limit } } };
  };

  it.each(["/setup", "/setup/oauth/start", "/setup/oauth/callback"])(
    "%s は接続元 IP で数え、超過したら 429 の HTML を返す",
    async (path) => {
      const { token } = await issue();
      const { limit, bindings } = limited();
      const res = await app.request(
        `${path}?token=${token}`,
        { headers: { "CF-Connecting-IP": "192.0.2.1" } },
        bindings,
      );

      expect(res.status).toBe(429);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("retry-after")).toBe("60");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(limit.mock.calls).toEqual([[{ key: "ip:192.0.2.1" }]]);
    },
  );

  it.each(["/setup", "/setup/oauth/start"])(
    "%s を 1 リクエストにつき 1 回だけ数える",
    async (path) => {
      const { token } = await issue();
      const limit = vi.fn<RateLimit["limit"]>(() =>
        Promise.resolve({ success: true }),
      );
      const res = await open(`${path}?token=${token}`, {
        ...env,
        RATE_LIMITER: { limit },
      });
      expect(res.status).not.toBe(429);
      expect(limit).toHaveBeenCalledTimes(1);
    },
  );

  it("マスターキー付きの発行と状態の確認は数えない", async () => {
    const { limit, bindings } = limited();
    for (const [method, path] of [
      ["POST", "token"],
      ["GET", "status"],
    ] as const) {
      const res = await app.request(
        `/parse/_sheetdb/setup/${path}`,
        {
          method,
          headers: {
            "X-Parse-Application-Id": APP_ID,
            "X-Parse-Master-Key": MASTER_KEY,
          },
        },
        bindings,
      );
      expect(res.status).toBe(200);
    }
    expect(limit).not.toHaveBeenCalled();
  });

  it("rate_limit_enabled が false なら画面も制限しない", async () => {
    const { token } = await issue();
    await setConfig(db, env, "rate_limit_enabled", false);
    const { limit, bindings } = limited();
    expect((await open(`/setup?token=${token}`, bindings)).status).toBe(200);
    expect(limit).not.toHaveBeenCalled();
  });
});

describe("Google OAuth", () => {
  const SCOPE = "https://www.googleapis.com/auth/drive.file";
  const oauthEnv: Bindings = {
    ...env,
    GOOGLE_CLIENT_ID: "client-id",
    GOOGLE_CLIENT_SECRET: crypto.randomUUID(),
    CONFIG_ENCRYPTION_KEY: btoa(
      String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
    ),
  };
  const ORIGIN = "https://api.example.com";
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const granted = (body: Record<string, unknown> = {}) =>
    Response.json({
      access_token: "dummy-access",
      expires_in: 3600,
      scope: SCOPE,
      refresh_token: "dummy-refresh",
      ...body,
    });

  beforeEach(() => {
    fetchSpy.mockReset();
  });
  afterAll(() => {
    fetchSpy.mockRestore();
  });

  /** 同意画面へ進み、`state` と Cookie を取り出す。 */
  async function start(origin = ORIGIN) {
    const { token } = await issue();
    const res = await open(
      `${origin}/setup/oauth/start?token=${token}`,
      oauthEnv,
    );
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get("location")!);
    const setCookie = res.headers.get("set-cookie")!;
    return {
      token,
      url,
      setCookie,
      cookie: setCookie.split(";")[0]!,
      state: url.searchParams.get("state")!,
    };
  }
  const callback = (query: Record<string, string>, cookie = "") =>
    app.request(
      `${ORIGIN}/setup/oauth/callback?${new URLSearchParams(query).toString()}`,
      { headers: { cookie } },
      oauthEnv,
    );
  const savedToken = () => getConfig(db, oauthEnv, "google_refresh_token");

  it("必要なパラメータを付けて、同意画面へリダイレクトする", async () => {
    const { token, url, setCookie, state } = await start();

    expect(url.origin + url.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "client-id",
      redirect_uri: `${ORIGIN}/setup/oauth/callback`,
      scope: SCOPE,
      access_type: "offline",
      prompt: "consent",
      state,
    });
    expect(url.href).not.toContain(token);
    for (const attribute of [
      "HttpOnly",
      "SameSite=Lax",
      "Path=/setup",
      "Secure",
    ]) {
      expect(setCookie).toContain(attribute);
    }
  });

  it("http の開発環境では、Cookie に Secure を付けない", async () => {
    const { setCookie } = await start("http://localhost:8787");
    expect(setCookie).not.toContain("Secure");
  });

  it("認可コードを交換し、リフレッシュトークンを暗号化して保存する", async () => {
    const { state, cookie } = await start();
    fetchSpy.mockResolvedValueOnce(granted());

    const res = await callback({ state, code: "dummy-code" }, cookie);

    expect(res.status).toBe(200);
    expect(await res.text()).not.toMatch(/dummy-(access|refresh|code)/);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(init?.body as URLSearchParams)).toEqual({
      grant_type: "authorization_code",
      client_id: "client-id",
      client_secret: oauthEnv.GOOGLE_CLIENT_SECRET,
      code: "dummy-code",
      redirect_uri: `${ORIGIN}/setup/oauth/callback`,
    });
    expect(await savedToken()).toBe("dummy-refresh");
    expect(JSON.stringify(await db.select().from(configs))).not.toContain(
      "dummy-refresh",
    );

    // state は 1 回しか使えない
    const again = await callback({ state, code: "dummy-code" }, cookie);
    expect(again.status).toBe(400);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("Cookie が無いか、トークンが再発行されていれば 410 にする", async () => {
    const { state, cookie } = await start();
    expect((await callback({ state, code: "c" })).status).toBe(410);
    await issue();
    expect((await callback({ state, code: "c" }, cookie)).status).toBe(410);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("state が違えば、コードを交換しない", async () => {
    const { cookie } = await start();
    for (const query of [{ code: "c" }, { state: "wrong", code: "c" }]) {
      expect((await callback(query, cookie)).status).toBe(400);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("利用者が拒否したら、やり直しのリンクを表示する", async () => {
    const { token, state, cookie } = await start();
    const res = await callback({ state, error: "access_denied" }, cookie);

    expect(res.status).toBe(400);
    expect(await res.text()).toContain(`/setup/oauth/start?token=${token}`);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["スコープ不足", () => granted({ scope: "openid" })],
    ["リフレッシュトークン無し", () => granted({ refresh_token: undefined })],
    [
      "コードの失効",
      () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    ],
    ["Google の障害", () => new Response(null, { status: 503 })],
    ["不正な応答", () => new Response("not json")],
  ])("%s なら保存せず、やり直しを案内する", async (_name, reply) => {
    const { state, cookie } = await start();
    fetchSpy.mockResolvedValueOnce(reply());

    const res = await callback({ state, code: "c" }, cookie);

    expect(res.status).toBe(502);
    expect(await res.text()).toContain("もう一度ログインする");
    expect(await savedToken()).toBeUndefined();
  });

  it("クライアントの設定の誤りは 500 にし、秘匿情報を出さない", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { state, cookie } = await start();
      fetchSpy.mockResolvedValueOnce(
        Response.json(
          { error: "invalid_client", error_description: "dummy-detail" },
          { status: 401 },
        ),
      );
      const res = await callback({ state, code: "dummy-code" }, cookie);

      expect(res.status).toBe(500);
      const output = (await res.text()) + JSON.stringify(log.mock.calls);
      for (const secret of [
        "dummy-detail",
        "dummy-code",
        oauthEnv.GOOGLE_CLIENT_SECRET!,
      ]) {
        expect(output).not.toContain(secret);
      }
    } finally {
      log.mockRestore();
    }
  });
});
