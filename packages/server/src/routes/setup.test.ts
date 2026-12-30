import { env as testEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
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

it("GET /setup/oauth/start は、実装されるまで 501 を返す", async () => {
  const { token } = await issue();
  const res = await open(`/setup/oauth/start?token=${token}`);
  expect(res.status).toBe(501);
});
