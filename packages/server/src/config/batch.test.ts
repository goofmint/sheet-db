import { env as testEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db/index.ts";
import { configs } from "../db/schema.ts";
import { ConfigError, getConfigs, setConfig, updateConfigs } from "./index.ts";

const db = createDb(testEnv.DB);
const env = {
  CONFIG_ENCRYPTION_KEY: btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  ),
};

beforeEach(async () => {
  await db.delete(configs);
});

describe("getConfigs / updateConfigs", () => {
  it("保存と削除をまとめて行い、暗号化と既定値も適用する", async () => {
    await setConfig(db, env, "app_name", "old");
    await updateConfigs(db, env, {
      set: { google_refresh_token: "dummy-refresh", query_limit_max: 5 },
      remove: ["app_name"],
    });

    expect(
      await getConfigs(db, env, [
        "google_refresh_token",
        "query_limit_max",
        "app_name",
        "cache_ttl_seconds",
      ]),
    ).toEqual({
      google_refresh_token: "dummy-refresh",
      query_limit_max: 5,
      app_name: undefined,
      cache_ttl_seconds: 1800,
    });
    expect(JSON.stringify(await db.select().from(configs))).not.toContain(
      "dummy-refresh",
    );
  });

  it("1 件でも不正なら、何も変更しない", async () => {
    await setConfig(db, env, "app_name", "old");
    await expect(
      updateConfigs(db, env, {
        set: { spreadsheet_id: "sheet-1", query_limit_max: -1 },
        remove: ["app_name"],
      }),
    ).rejects.toThrow(ConfigError);
    expect(await getConfigs(db, env, ["app_name", "spreadsheet_id"])).toEqual({
      app_name: "old",
      spreadsheet_id: undefined,
    });
  });

  it("D1 の書き込みエラーに値を含めない", async () => {
    const broken = createDb({
      prepare: () => ({ bind: () => ({}) }),
      batch: () => Promise.reject(new Error("dummy-name")),
    } as unknown as D1Database);
    await expect(
      updateConfigs(broken, env, {
        set: { app_name: "dummy-name" },
        remove: ["public_url"],
      }),
    ).rejects.toThrow(
      new ConfigError("設定 app_name, public_url を更新できません"),
    );
  });
});
