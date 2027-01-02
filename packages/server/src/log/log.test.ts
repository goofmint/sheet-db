import { env } from "cloudflare:workers";
import { PARSE_ERROR_CODES } from "@sheetdb/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logsOf } from "../../test/logs.ts";
import { ConfigError, setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs } from "../db/schema.ts";
import { EmailSendError } from "../email/errors.ts";
import { ParseError } from "../errors/index.ts";
import { GoogleAuthError } from "../google/index.ts";
import { SheetsApiError } from "../sheets/errors.ts";
import { StorageError } from "../storage/errors.ts";
import { log, logError, withLogContext } from "./index.ts";
import {
  LOG_SETTINGS_TTL_MS,
  loadLogLevel,
  loadLogRetentionDays,
  resetLogSettings,
} from "./settings.ts";
import { maskSensitive } from "./mask.ts";

const out = vi.spyOn(console, "log");
const warn = vi.spyOn(console, "warn");
const error = vi.spyOn(console, "error");
beforeEach(() => {
  for (const spy of [out, warn, error]) spy.mockReturnValue();
});
afterEach(() => {
  for (const spy of [out, warn, error]) spy.mockReset();
});

describe("maskSensitive", () => {
  it.each([
    "token",
    "secret",
    "password",
    "authorization",
    "Authorization",
    "refresh_token",
    "refreshToken",
    "sessionToken",
    "SESSION_TOKEN",
    "masterKey",
    "master_key",
    "X-Parse-Master-Key",
    "apiKey",
    "key",
    "s3AccessKeyId",
    "_password_hash",
  ])("%s の値を隠す", (key) => {
    expect(maskSensitive({ [key]: "dummy" })).toEqual({ [key]: "[REDACTED]" });
  });

  it("入れ子と配列の中も隠し、それ以外は残す", () => {
    expect(
      maskSensitive({
        sheetName: "Todo",
        status: 429,
        list: [{ token: { nested: "dummy" }, ok: true }, null],
        keyboard: "残す",
      }),
    ).toEqual({
      sheetName: "Todo",
      status: 429,
      list: [{ token: "[REDACTED]", ok: true }, null],
      keyboard: "残す",
    });
  });

  it("URL のクエリ文字列とフラグメントを落とす", () => {
    expect(
      maskSensitive({
        a: "https://example.com/p?token=dummy#x",
        b: "GET https://example.com/p?q=dummy failed",
        c: new URL("https://example.com/p?q=dummy"),
        d: "本当ですか?",
      }),
    ).toEqual({
      a: "https://example.com/p",
      b: "GET https://example.com/p failed",
      c: "https://example.com/p",
      d: "本当ですか?",
    });
  });

  it("toJSON で秘匿情報を出力させない", () => {
    const value = { toJSON: () => ({ token: "dummy" }), status: 1 };
    expect(JSON.stringify(maskSensitive(value))).toBe('{"status":1}');
  });

  it("例外は種類だけにし、JSON にできない値でも失敗しない", () => {
    const loop: Record<string, unknown> = { size: 1n };
    loop.self = loop;
    expect(
      JSON.stringify(maskSensitive({ cause: new TypeError("dummy"), loop })),
    ).toMatch(/^\{"cause":\{"errorName":"TypeError"\},.*\[TRUNCATED\]/);
  });
});

describe("log", () => {
  it("1 行の JSON をレベルに応じた console に出す", () => {
    withLogContext({ requestId: "req-1", level: "debug" }, () => {
      log("debug", "cache_refresh_failed");
      log("info", "cache_refresh_failed", { className: "Todo" });
      log("warn", "cache_refresh_failed", { durationMs: 5 });
      log("error", "cache_refresh_failed");
    });

    const common = { event: "cache_refresh_failed", requestId: "req-1" };
    expect(logsOf(out)).toEqual([
      { ...common, level: "debug" },
      { ...common, level: "info", className: "Todo" },
    ]);
    expect(logsOf(warn)).toEqual([{ ...common, level: "warn", durationMs: 5 }]);
    expect(logsOf(error)).toEqual([{ ...common, level: "error" }]);
    const { ts } = JSON.parse(String(error.mock.calls[0]?.[0])) as {
      ts: string;
    };
    expect(new Date(ts).toISOString()).toBe(ts);
  });

  it("設定したレベル未満は出さず、既定では info 以上を出す", () => {
    log("debug", "internal_error");
    log("info", "internal_error");
    withLogContext({ level: "error" }, () => {
      log("warn", "internal_error");
      log("error", "internal_error");
    });

    expect(logsOf(out)).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledOnce();
  });

  it("必須の項目は上書きできない", () => {
    log("info", "internal_error", { level: "x", event: "x", ts: "x" });

    expect(logsOf(out)).toEqual([{ level: "info", event: "internal_error" }]);
    expect(out.mock.calls.join()).not.toContain('"x"');
  });
});

describe("logError", () => {
  it.each([
    [
      new ParseError(PARSE_ERROR_CODES.InvalidQuery, "Bad query."),
      { errorName: "ParseError", code: 102, message: "Bad query." },
    ],
    [
      new ParseError(PARSE_ERROR_CODES.InternalServerError, "dummy"),
      { errorName: "ParseError", code: 1 },
    ],
    [
      new ConfigError("設定 x が不正です"),
      { errorName: "ConfigError", message: "設定 x が不正です" },
    ],
    [
      new SheetsApiError("rate_limited", 403, "rateLimitExceeded"),
      {
        errorName: "SheetsApiError",
        errorKind: "quota",
        errorCode: "rate_limited",
        status: 403,
        reason: "rateLimitExceeded",
        message: expect.any(String) as string,
      },
    ],
    [
      new GoogleAuthError("refresh_token_revoked", "invalid_grant", 400),
      {
        errorName: "GoogleAuthError",
        errorKind: "auth",
        errorCode: "refresh_token_revoked",
        status: 400,
        reason: "invalid_grant",
        message: expect.any(String) as string,
      },
    ],
    [
      new StorageError("unavailable", undefined, 503),
      {
        errorName: "StorageError",
        errorKind: "unavailable",
        errorCode: "unavailable",
        status: 503,
        message: expect.any(String) as string,
      },
    ],
    [
      new EmailSendError("E_RATE_LIMIT_EXCEEDED"),
      { errorName: "EmailSendError", errorCode: "E_RATE_LIMIT_EXCEEDED" },
    ],
    [
      Object.assign(new RangeError("dummy"), { name: "dummy" }),
      { errorName: "RangeError" },
    ],
    ["dummy", { errorName: "string" }],
  ])("%o は出してよい項目だけを残す", (thrown, expected) => {
    logError("internal_error", thrown);

    expect(logsOf(error)).toEqual([
      { level: "error", event: "internal_error", ...expected },
    ]);
  });
});

describe("loadLogLevel / loadLogRetentionDays", () => {
  const db = createDb(env.DB);
  beforeEach(async () => {
    resetLogSettings();
    await db.delete(configs);
  });
  afterEach(() => {
    resetLogSettings();
  });

  it("設定が無ければ info、あればその値を返す", async () => {
    expect(await loadLogLevel(env)).toBe("info");
    resetLogSettings();
    await setConfig(db, env, "log_level", "debug");
    expect(await loadLogLevel(env)).toBe("debug");
  });

  it("変更は、使い回す時間が過ぎてから反映する", async () => {
    await loadLogLevel(env, 0);
    await setConfig(db, env, "log_level", "error");

    expect(await loadLogLevel(env, LOG_SETTINGS_TTL_MS - 1)).toBe("info");
    expect(await loadLogLevel(env, LOG_SETTINGS_TTL_MS)).toBe("error");
  });

  it("値が不正な場合と、D1 を読めない場合は info とする", async () => {
    await db
      .insert(configs)
      .values({ key: "log_level", value: "loud", createdAt: 0, updatedAt: 0 });
    expect(await loadLogLevel(env)).toBe("info");

    resetLogSettings();
    const broken = {
      prepare: () => {
        throw new Error("down");
      },
    } as unknown as D1Database;
    expect(await loadLogLevel({ DB: broken })).toBe("info");
  });
  it("保持期間も同じ時間だけ使い回す", async () => {
    expect(await loadLogRetentionDays(env, 0)).toBe(7);
    await setConfig(db, env, "log_retention_days", 30);

    const ttl = LOG_SETTINGS_TTL_MS;
    expect(await loadLogRetentionDays(env, ttl - 1)).toBe(7);
    expect(await loadLogRetentionDays(env, ttl)).toBe(30);
  });

  it("保持期間の値が不正なら、使い回す間も例外にする", async () => {
    await db.insert(configs).values({
      key: "log_retention_days",
      value: "0",
      createdAt: 0,
      updatedAt: 0,
    });
    await expect(loadLogRetentionDays(env, 0)).rejects.toThrow(
      "log_retention_days",
    );
    await setConfig(db, env, "log_retention_days", 30);

    await expect(loadLogRetentionDays(env, 1)).rejects.toThrow(
      "log_retention_days",
    );
    expect(await loadLogLevel(env, 1)).toBe("info");
  });
});
