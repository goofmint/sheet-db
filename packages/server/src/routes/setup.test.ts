import { env as testEnv } from "cloudflare:workers";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  type FakeSheet,
  fakeClient,
  sheet,
} from "../../test/fake-sheets-client.ts";
import { createApp } from "../app.ts";
import { getCachedSheet } from "../cache/index.ts";
import { getConfig, setConfig, updateConfigs } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheSheets, configs } from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { issueSetupToken } from "../setup/index.ts";
import { SheetsApiError } from "../sheets/index.ts";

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
  await db.delete(cacheSheets);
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

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      "/setup/picker?target=spreadsheet",
    );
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

  describe("Google Picker", () => {
    const CLIENT_ID = "123456789-abc.apps.googleusercontent.com";
    /** 認証情報ごとに別のキャッシュになるよう、テストごとに変える。 */
    let pickerEnv: Bindings;
    let cookie: string;
    let token: string;
    let fake: ReturnType<typeof fakeClient>;

    const useSheets = (sheets?: Record<string, FakeSheet>) => {
      fake = fakeClient(sheets);
      setSheetWriterDependencies({
        createClient: () => Promise.resolve(fake.client),
      });
    };
    afterEach(() => {
      setSheetWriterDependencies();
    });

    beforeEach(async () => {
      useSheets();
      pickerEnv = {
        ...oauthEnv,
        GOOGLE_CLIENT_ID: CLIENT_ID,
        GOOGLE_CLIENT_SECRET: crypto.randomUUID(),
      };
      ({ token } = await issue());
      cookie = `sheetdb_setup=${token}`;
      await updateConfigs(db, pickerEnv, {
        set: {
          google_refresh_token: "dummy-refresh",
          google_api_key: "dummy-browser-key",
          google_project_number: "123456789",
        },
      });
    });

    /** URL の一部で応答を選ぶ。トークンの取得には常に成功する。 */
    const reply = (replies: Record<string, () => Response>) => {
      fetchSpy.mockImplementation((input) => {
        const url = input instanceof Request ? input.url : String(input);
        const found = Object.entries({
          "oauth2.googleapis.com/token": granted,
          ...replies,
        }).find(([part]) => url.includes(part));
        if (!found) throw new Error("想定外の fetch 呼び出し");
        return Promise.resolve(found[1]());
      });
    };
    const openPicker = (query = "", headers = { cookie }) =>
      app.request(`${ORIGIN}/setup/picker${query}`, { headers }, pickerEnv);
    const select = (form: Record<string, string>) =>
      app.request(
        `${ORIGIN}/setup/select`,
        { method: "POST", body: new URLSearchParams({ token, ...form }) },
        pickerEnv,
      );
    const meta = () =>
      Response.json({ properties: { timeZone: "Asia/Tokyo" }, sheets: [] });
    const folder = (body: Record<string, unknown> = {}) =>
      Response.json({
        mimeType: "application/vnd.google-apps.folder",
        trashed: false,
        capabilities: { canAddChildren: true },
        ...body,
      });
    const pickerConfig = (html: string) =>
      JSON.parse(
        /<script id="picker-config"[^>]*>([^<]*)</.exec(html)![1]!,
      ) as Record<string, unknown>;

    it("スプレッドシートの Picker に、必要な設定だけを渡す", async () => {
      reply({});
      const res = await openPicker();

      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("strict-origin");
      const html = await res.text();
      expect(pickerConfig(html)).toEqual({
        target: "spreadsheet",
        field: "spreadsheetId",
        accessToken: "dummy-access",
        appId: "123456789",
        developerKey: "dummy-browser-key",
      });
      expect(html).toContain('src="https://apis.google.com/js/api.js"');
      expect(html).not.toContain("dummy-refresh");
      expect(html).not.toContain(pickerEnv.GOOGLE_CLIENT_SECRET);

      const nonce = /<script nonce="([^"]+)"/.exec(html)?.[1];
      expect(res.headers.get("content-security-policy")).toContain(
        `script-src 'nonce-${nonce}' https://apis.google.com`,
      );
    });

    it("フォルダの Picker でも、設定の値で script 要素を閉じられない", async () => {
      reply({});
      await setConfig(db, pickerEnv, "google_api_key", "</script><b>");
      const html = await (await openPicker("?target=folder")).text();

      expect(html).not.toContain("</script><b>");
      expect(pickerConfig(html)).toMatchObject({
        target: "folder",
        field: "folderId",
        developerKey: "</script><b>",
      });
    });

    it.each([
      [["google_api_key"]],
      [["google_project_number"]],
      [["google_api_key", "google_project_number"]],
    ] as const)("設定 %j が無ければ、不足を表示する", async (keys) => {
      await updateConfigs(db, pickerEnv, { remove: keys });
      const res = await openPicker();

      expect(res.status).toBe(500);
      expect(await res.text()).toContain(
        `設定 ${keys.join(", ")} がありません`,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("トークンの Cookie が無ければ 410 にする", async () => {
      expect((await openPicker("", { cookie: "" })).status).toBe(410);
    });

    it("未ログインか、認可が取り消されていれば、ログインを案内する", async () => {
      reply({
        "oauth2.googleapis.com/token": () =>
          Response.json({ error: "invalid_grant" }, { status: 400 }),
      });
      expect((await openPicker()).status).toBe(400);

      await updateConfigs(db, pickerEnv, { remove: ["google_refresh_token"] });
      const res = await openPicker();
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(`/setup/oauth/start?token=${token}`);
    });

    it("アクセストークンを取得できなければ 500 にする", async () => {
      const log = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      try {
        reply({
          "oauth2.googleapis.com/token": () =>
            Response.json({ error: "invalid_client" }, { status: 401 }),
        });
        expect((await openPicker()).status).toBe(500);
      } finally {
        log.mockRestore();
      }
    });

    it("スプレッドシートを確かめて保存し、キャッシュを破棄する", async () => {
      reply({ "sheets.googleapis.com/v4/spreadsheets/sheet-1": meta });
      await db.insert(cacheSheets).values({
        sheetName: "Old",
        columns: ["objectId"],
        rowCount: 2,
        fetchedAt: 1,
        expiresAt: 1,
      });

      const res = await select({ spreadsheetId: "sheet-1" });

      expect(res.status).toBe(200);
      expect(await getConfig(db, pickerEnv, "spreadsheet_id")).toBe("sheet-1");
      expect(await getCachedSheet(db, "Old")).toBeUndefined();
    });

    it("保存先が Google Drive なら、続けてフォルダを選んで保存する", async () => {
      reply({
        "/v4/spreadsheets/sheet-1": meta,
        "/drive/v3/files/folder-1": folder,
      });
      await setConfig(db, pickerEnv, "storage_provider", "google_drive");

      const first = await select({ spreadsheetId: "sheet-1" });
      expect(first.status).toBe(303);
      expect(first.headers.get("location")).toBe("/setup/picker?target=folder");

      expect((await select({ folderId: "folder-1" })).status).toBe(200);
      expect(await getConfig(db, pickerEnv, "google_drive_folder_id")).toBe(
        "folder-1",
      );
    });

    it.each([403, 404])(
      "開けないスプレッドシート（%i）は保存せず、選び直しを案内する",
      async (status) => {
        reply({
          "/v4/spreadsheets/": () => Response.json({ error: {} }, { status }),
        });
        const res = await select({ spreadsheetId: "sheet-1" });

        expect(res.status).toBe(400);
        expect(await res.text()).toContain("/setup/picker?target=spreadsheet");
        expect(await getConfig(db, pickerEnv, "spreadsheet_id")).toBe(
          undefined,
        );
      },
    );

    it.each([
      ["見つからない", () => new Response(null, { status: 404 })],
      ["フォルダでない", () => folder({ mimeType: "text/plain" })],
      ["ゴミ箱にある", () => folder({ trashed: true })],
      [
        "追加できない",
        () => folder({ capabilities: { canAddChildren: false } }),
      ],
    ])("%sフォルダは保存しない", async (_name, response) => {
      reply({ "/drive/v3/files/": response });
      expect((await select({ folderId: "folder-1" })).status).toBe(400);
      expect(
        await getConfig(db, pickerEnv, "google_drive_folder_id"),
      ).toBeUndefined();
    });

    it.each([
      () => new Response(null, { status: 503 }),
      () => {
        throw new Error("dummy-access");
      },
    ])("Drive の障害は 500 にし、詳細を出さない (%#)", async (response) => {
      const log = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      try {
        reply({ "/drive/v3/files/": response });
        expect((await select({ folderId: "folder-1" })).status).toBe(500);
        expect(JSON.stringify(log.mock.calls)).not.toContain("dummy-access");
      } finally {
        log.mockRestore();
      }
    });

    const status = async () => (await call("GET", "status")).json();

    it("既定シートを作成し、トークンを失効させて完了する", async () => {
      reply({ "/v4/spreadsheets/sheet-1": meta });
      const res = await select({ spreadsheetId: "sheet-1" });

      expect(res.status).toBe(200);
      expect(await res.text()).toContain("セットアップが完了しました");
      expect(res.headers.get("set-cookie")).toMatch(
        /^sheetdb_setup=;.*Max-Age=0/,
      );
      for (const name of ["_Users", "_Groups", "_Files"]) {
        expect(fake.cells(name)[0]).toContain("objectId");
      }
      expect(await status()).toMatchObject({
        state: "completed",
        spreadsheetId: "sheet-1",
      });
      const keys = (await db.select().from(configs)).map(({ key }) => key);
      expect(keys.filter((key) => key.startsWith("setup_"))).toEqual([
        "setup_completed_at",
      ]);
      expect((await open(`/setup?token=${token}`)).status).toBe(410);
      expect((await openPicker()).status).toBe(410);
    });

    it("完了後も、再発行したトークンでやり直せる", async () => {
      reply({ "/v4/spreadsheets/": meta });
      await select({ spreadsheetId: "sheet-1" });

      ({ token } = await issue());
      expect(await status()).toEqual({
        state: "pending",
        spreadsheetId: "sheet-1",
      });
      expect((await select({ spreadsheetId: "sheet-2" })).status).toBe(200);
      expect(await status()).toMatchObject({
        state: "completed",
        spreadsheetId: "sheet-2",
      });
    });

    it.each([
      ["permission_denied", 400, "選択したファイルを使えません"],
      ["server_error", 500, "既定シートを準備できませんでした"],
    ] as const)(
      "シートの準備が %s で失敗したら、完了とせずやり直せる",
      async (reason, code, title) => {
        const log = vi
          .spyOn(console, "error")
          .mockImplementation(() => undefined);
        try {
          reply({ "/v4/spreadsheets/": meta });
          fake.client.getSpreadsheetMeta.mockRejectedValueOnce(
            new SheetsApiError(reason),
          );
          const res = await select({ spreadsheetId: "sheet-1" });
          expect(res.status).toBe(code);
          expect(await res.text()).toContain(title);
          expect(await status()).toMatchObject({ state: "pending" });

          expect((await select({ spreadsheetId: "sheet-1" })).status).toBe(200);
          expect(await status()).toMatchObject({ state: "completed" });
        } finally {
          log.mockRestore();
        }
      },
    );

    it("既存のシートの内容が原因なら、理由を表示する", async () => {
      reply({ "/v4/spreadsheets/": meta });
      useSheets({ _Users: sheet([["objectId", "objectId"], []]) });
      const res = await select({ spreadsheetId: "sheet-1" });

      expect(res.status).toBe(400);
      expect(await res.text()).toContain(
        "スプレッドシートの内容を確認してください",
      );
      expect(await status()).toMatchObject({ state: "pending" });
    });

    it("処理中にトークンが再発行されたら、新しいトークンを残す", async () => {
      reply({ "/v4/spreadsheets/": meta });
      let reissued = "";
      const original = fake.client.getSpreadsheetMeta.getMockImplementation()!;
      fake.client.getSpreadsheetMeta.mockImplementationOnce(async () => {
        reissued = (await issueSetupToken(db, env)).token;
        return original();
      });

      expect((await select({ spreadsheetId: "sheet-1" })).status).toBe(410);
      expect(await status()).toMatchObject({ state: "pending" });
      expect((await open(`/setup?token=${reissued}`)).status).toBe(200);
    });

    it("準備中に別のスプレッドシートが選ばれたら、完了しない", async () => {
      reply({ "/v4/spreadsheets/": meta });
      const original = fake.client.getSpreadsheetMeta.getMockImplementation()!;
      fake.client.getSpreadsheetMeta.mockImplementationOnce(async () => {
        await setConfig(db, pickerEnv, "spreadsheet_id", "sheet-2");
        return original();
      });

      expect((await select({ spreadsheetId: "sheet-1" })).status).toBe(410);
      expect(await status()).toEqual({
        state: "pending",
        spreadsheetId: "sheet-2",
      });
      expect((await open(`/setup?token=${token}`)).status).toBe(200);
    });

    it("準備済みでも閲覧専用なら、選び直しを案内する", async () => {
      reply({ "/v4/spreadsheets/": meta });
      await select({ spreadsheetId: "sheet-1" });
      ({ token } = await issue());
      const before = structuredClone(fake.cells("_Users"));
      fake.client.updateValues.mockRejectedValueOnce(
        new SheetsApiError("permission_denied", 403),
      );

      expect((await select({ spreadsheetId: "sheet-1" })).status).toBe(400);
      expect(await status()).toMatchObject({ state: "pending" });

      expect((await select({ spreadsheetId: "sheet-1" })).status).toBe(200);
      expect(fake.cells("_Users")).toEqual(before);
    });

    it("スプレッドシートを選ぶ前にフォルダを送っても、完了しない", async () => {
      reply({ "/drive/v3/files/folder-1": folder });
      const res = await select({ folderId: "folder-1" });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(
        "/setup/picker?target=spreadsheet",
      );
    });

    it("不正な入力は、Google に問い合わせずに拒否する", async () => {
      for (const form of [
        {},
        { spreadsheetId: "a/b" },
        { spreadsheetId: "a", folderId: "b" },
      ]) {
        expect((await select(form)).status).toBe(400);
      }
      expect(
        (await select({ token: "wrong", spreadsheetId: "a" })).status,
      ).toBe(410);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
