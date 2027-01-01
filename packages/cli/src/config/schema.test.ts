import { describe, expect, it } from "vitest";
import { configSchema, createDraft, validate } from "./schema.ts";

const minimal = {
  version: 1,
  projectName: "My App",
  workerName: "my-app",
  settings: {},
  secrets: [],
};

describe("configSchema", () => {
  it("最小構成と全項目を受け付ける", () => {
    expect(validate(configSchema, minimal).ok).toBe(true);
    const full = {
      ...minimal,
      customDomain: "api.example.com",
      d1DatabaseId: "11111111-2222-4333-8444-555555555555",
      endpoint: "https://api.example.com",
      githubActionsSecrets: true,
      settings: {
        storage_provider: "s3",
        s3_endpoint: "https://s3.example.com",
        s3_bucket: "files",
        s3_region: "auto",
        s3_public_base_url: "https://cdn.example.com/files",
        cache_ttl_seconds: 60,
        allow_create_sheet_via_api: false,
        allow_add_column_via_api: true,
        auth0_domain: "example.auth0.com",
        auth0_client_id: "client",
        email_from: "noreply@example.com",
        app_name: "My App",
        public_url: "https://api.example.com/parse",
        verify_user_emails: true,
      },
      secrets: ["MASTER_KEY", "GOOGLE_CLIENT_SECRET"],
    };
    expect(validate(configSchema, full)).toEqual({ ok: true, value: full });
  });

  it.each([
    ["未知のバージョン", { version: 2 }],
    ["空のプロジェクト名", { projectName: "  " }],
    ["大文字の Worker 名", { workerName: "My-App" }],
    ["末尾がハイフンの Worker 名", { workerName: "app-" }],
    ["64 文字の Worker 名", { workerName: "a".repeat(64) }],
    ["URL 形式のドメイン", { customDomain: "https://example.com" }],
    ["ドットの無いドメイン", { customDomain: "localhost" }],
    ["UUID でない D1 の ID", { d1DatabaseId: "my-app-db" }],
    ["http の公開 URL", { endpoint: "http://example.com" }],
    ["パス付きの公開 URL", { endpoint: "https://example.com/parse" }],
    ["真偽値でない登録済みフラグ", { githubActionsSecrets: "dummy" }],
    ["未知の保存先", { settings: { storage_provider: "r2" } }],
    ["負の TTL", { settings: { cache_ttl_seconds: -1 } }],
    ["短すぎる TTL", { settings: { cache_ttl_seconds: 59 } }],
    ["長すぎる TTL", { settings: { cache_ttl_seconds: 86_401 } }],
    ["小数の TTL", { settings: { cache_ttl_seconds: 1.5 } }],
    ["http(s) 以外の URL", { settings: { public_url: "ftp://example.com" } }],
    ["NUL を含む文字列", { settings: { s3_region: "a\0b" } }],
    ["URL でない文字列", { settings: { public_url: "example" } }],
    [
      "認証情報付きの URL",
      { settings: { s3_endpoint: "https://user:pass@example.com" } },
    ],
    [
      "クエリ付きの URL",
      { settings: { s3_public_base_url: "https://example.com/?token=x" } },
    ],
    ["未知の Secret 名", { secrets: ["UNKNOWN"] }],
    ["重複した Secret 名", { secrets: ["MASTER_KEY", "MASTER_KEY"] }],
  ])("%s を拒否する", (_, override) => {
    expect(validate(configSchema, { ...minimal, ...override }).ok).toBe(false);
  });

  it.each([
    ["トップレベル", { MASTER_KEY: "dummy-value" }],
    ["settings", { settings: { google_refresh_token: "dummy-value" } }],
    ["secrets", { secrets: ["dummy-value"] }],
  ])("%s の秘匿値を拒否し、値をメッセージに含めない", (_, override) => {
    const result = validate(configSchema, { ...minimal, ...override });
    if (result.ok) {
      expect.fail("拒否されるはず");
    }
    expect(result.message).not.toContain("dummy-value");
  });
});

describe("createDraft", () => {
  it("既存の設定を複製し、元の値を変えない", () => {
    const existing = configSchema.parse(minimal);
    const draft = createDraft(existing);
    draft.settings.cache_ttl_seconds = 1;
    expect(existing.settings).toEqual({});
    expect(createDraft()).toEqual({ version: 1, settings: {}, secrets: [] });
  });
});
