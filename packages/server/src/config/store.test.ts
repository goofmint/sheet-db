import { CONFIG_DEFAULTS } from "@sheetdb/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../db/index.ts";
import { ConfigError, getAllConfig, getConfig, setConfig } from "./index.ts";

interface Row {
  value: string;
  createdAt: number;
  updatedAt: number;
}

/** `configs` への SELECT と UPSERT だけを解釈する D1 の代用。 */
function fakeDb(initial: Record<string, string> = {}) {
  const rows = new Map<string, Row>(
    Object.entries(initial).map(([key, value]) => [
      key,
      { value, createdAt: 1, updatedAt: 1 },
    ]),
  );
  const prepare = (query: string) => ({
    bind: (...params: unknown[]) => ({
      raw: () => {
        const [key] = params as string[];
        if (key === undefined) {
          return Promise.resolve([...rows].map(([k, r]) => [k, r.value]));
        }
        const row = rows.get(key);
        return Promise.resolve(row ? [[row.value]] : []);
      },
      run: () => {
        expect(query).toContain(
          'on conflict ("configs"."key") do update set "value" = ?, "updated_at" = ?',
        );
        const [key, value, createdAt, updatedAt, newValue, newUpdatedAt] =
          params as [string, string, number, number, string, number];
        const existing = rows.get(key);
        rows.set(
          key,
          existing
            ? { ...existing, value: newValue, updatedAt: newUpdatedAt }
            : { value, createdAt, updatedAt },
        );
        return Promise.resolve({ success: true });
      },
    }),
  });
  return { db: createDb({ prepare } as unknown as D1Database), rows };
}

const env = {
  CONFIG_ENCRYPTION_KEY: btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  ),
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getConfig", () => {
  it("行が無ければ既定値を返し、既定値も無ければ undefined を返す", async () => {
    const { db } = fakeDb();

    expect(await getConfig(db, {}, "cache_ttl_seconds")).toBe(1800);
    expect(await getConfig(db, {}, "spreadsheet_id")).toBeUndefined();
    expect(await getConfig(db, {}, "google_refresh_token")).toBeUndefined();
  });

  it("既定の ACL は共有の定数ではなくコピーを返す", async () => {
    const { db } = fakeDb();

    for (const acl of [
      await getConfig(db, {}, "default_acl"),
      (await getAllConfig(db, {})).default_acl,
    ]) {
      expect(acl).toEqual(CONFIG_DEFAULTS.default_acl);
      expect(acl).not.toBe(CONFIG_DEFAULTS.default_acl);
    }
  });

  it("保存された値を型に変換し、既定値より優先する", async () => {
    const { db } = fakeDb({
      cache_ttl_seconds: "60",
      allow_create_sheet_via_api: "false",
      default_acl: '{"*":{"read":true}}',
    });

    expect(await getConfig(db, {}, "cache_ttl_seconds")).toBe(60);
    expect(await getConfig(db, {}, "allow_create_sheet_via_api")).toBe(false);
    expect(await getConfig(db, {}, "default_acl")).toEqual({
      "*": { read: true },
    });
  });

  it("不正な値を既定値で代用しない", async () => {
    const { db } = fakeDb({ cache_ttl_seconds: "abc" });

    await expect(getConfig(db, {}, "cache_ttl_seconds")).rejects.toThrow(
      new ConfigError("設定 cache_ttl_seconds の値が不正です"),
    );
  });

  it("平文で保存されたリフレッシュトークンを受け付けない", async () => {
    const { db } = fakeDb({ google_refresh_token: "plain-token" });

    await expect(getConfig(db, env, "google_refresh_token")).rejects.toThrow(
      new ConfigError("暗号化された値の形式が不正です"),
    );
  });
});

describe("getAllConfig", () => {
  it("設定が空なら既定値だけを返す", async () => {
    expect(await getAllConfig(fakeDb().db, {})).toEqual(CONFIG_DEFAULTS);
  });

  it("保存値の変換・復号と既定値の適用を行い、未知のキーを無視する", async () => {
    const { db } = fakeDb({ query_limit_max: "10", legacy_key: "x" });
    await setConfig(db, env, "google_refresh_token", "dummy-token");

    expect(await getAllConfig(db, env)).toEqual({
      ...CONFIG_DEFAULTS,
      query_limit_max: 10,
      google_refresh_token: "dummy-token",
    });
  });
});

describe("setConfig", () => {
  it("新規作成では両方の時刻を、更新では updated_at だけを Unix 秒で設定する", async () => {
    const { db, rows } = fakeDb();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_999);
    await setConfig(db, {}, "app_name", "before");
    expect(rows.get("app_name")).toEqual({
      value: "before",
      createdAt: 1000,
      updatedAt: 1000,
    });

    now.mockReturnValue(2_000_000);
    await setConfig(db, {}, "app_name", "after");
    expect(rows.get("app_name")).toEqual({
      value: "after",
      createdAt: 1000,
      updatedAt: 2000,
    });
  });

  it("リフレッシュトークンは暗号化して保存し、読み出しで復号する", async () => {
    const { db, rows } = fakeDb();
    await setConfig(db, env, "google_refresh_token", "dummy-token");

    const stored = rows.get("google_refresh_token")!.value;
    expect(stored).toMatch(/^v1:/);
    expect(stored).not.toContain("dummy-token");
    expect(await getConfig(db, env, "google_refresh_token")).toBe(
      "dummy-token",
    );
  });

  it("暗号鍵が無ければ保存も復号もしない", async () => {
    const { db, rows } = fakeDb();
    const error = new ConfigError(
      "Workers Secret CONFIG_ENCRYPTION_KEY が設定されていません",
    );

    await expect(
      setConfig(db, {}, "google_refresh_token", "dummy-token"),
    ).rejects.toThrow(error);
    expect(rows.size).toBe(0);

    await setConfig(db, env, "google_refresh_token", "dummy-token");
    await expect(getConfig(db, {}, "google_refresh_token")).rejects.toThrow(
      error,
    );
  });

  it("不正な値は保存しない", async () => {
    const { db, rows } = fakeDb();

    await expect(setConfig(db, {}, "query_limit_max", -1)).rejects.toThrow(
      ConfigError,
    );
    expect(rows.size).toBe(0);
  });

  it("D1 の書き込みエラーにバインド値を含めない", async () => {
    const db = createDb({
      prepare: () => ({
        bind: () => ({ run: () => Promise.reject(new Error("D1_ERROR")) }),
      }),
    } as unknown as D1Database);

    const error = await setConfig(db, {}, "app_name", "dummy-name").catch(
      (e: unknown) => e,
    );

    expect(error).toEqual(new ConfigError("設定 app_name を保存できません"));
    expect((error as Error).cause).toBeUndefined();
  });
});
