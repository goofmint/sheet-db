import { describe, expect, it, vi } from "vitest";
import { createFakePrompter } from "../../test/fake-prompter.ts";
import { setupContext } from "../../test/setup-context.ts";
import { googleOAuthStep, oauthRedirectUri } from "./google-oauth.ts";
import type { SetupContext } from "./step.ts";

async function setup(
  replies: string[],
  overrides: Partial<SetupContext> = {},
  secrets: SetupContext["config"]["secrets"] = [],
) {
  const fake = createFakePrompter(replies);
  const password = vi.spyOn(fake.prompter, "password");
  const ctx = await setupContext({
    prompter: fake.prompter,
    config: { version: 1, workerName: "app", settings: {}, secrets },
    ...overrides,
  });
  return { fake, password, ctx };
}

describe("oauthRedirectUri", () => {
  it.each([
    [
      { customDomain: "api.example.com", workerName: "app" },
      "https://api.example.com/setup/oauth/callback",
    ],
    [
      { workerName: "app" },
      "https://app.<アカウントのサブドメイン>.workers.dev/setup/oauth/callback",
    ],
    [
      {},
      "https://<Worker 名>.<アカウントのサブドメイン>.workers.dev/setup/oauth/callback",
    ],
  ])("%j", (config, expected) => {
    expect(oauthRedirectUri(config)).toBe(expected);
  });
});

describe("googleOAuthStep", () => {
  it("手順を示し、シークレットは非表示で受け取ってメモリにだけ残す", async () => {
    const { fake, password, ctx } = await setup([
      " dummy-id ",
      "dummy-secret",
      "browser-key",
      "123456",
    ]);
    await googleOAuthStep.run(ctx);

    expect(ctx.answers).toEqual({
      GOOGLE_CLIENT_ID: "dummy-id",
      GOOGLE_CLIENT_SECRET: "dummy-secret",
    });
    expect(password).toHaveBeenCalledTimes(1);
    expect(ctx.config.settings).toEqual({
      google_api_key: "browser-key",
      google_project_number: "123456",
    });
    expect(fake.messages.join()).toContain("/setup/oauth/callback");
    expect(fake.messages.join()).toContain("https://docs.google.com/*");
    expect(fake.messages.join()).not.toContain("dummy-");
    expect(JSON.stringify(ctx.config)).not.toContain("dummy-");
    expect(ctx.config.secrets).toEqual([]);
  });

  it("カスタムドメインが無いときだけ、サブドメインの置き換えを案内する", async () => {
    const workersDev = await setup(["id", "secret", "key", "1"]);
    await googleOAuthStep.run(workersDev.ctx);
    expect(workersDev.fake.messages.join()).toContain("置き換える");

    const custom = await setup(["id", "secret", "key", "1"]);
    custom.ctx.config.customDomain = "api.example.com";
    await googleOAuthStep.run(custom.ctx);
    expect(custom.fake.messages.join()).toContain(
      "https://api.example.com/setup/oauth/callback",
    );
    expect(custom.fake.messages.join()).not.toContain("置き換える");
  });

  it("空の値と空白を含む値は聞き直す", async () => {
    const { fake, ctx } = await setup([
      "",
      "id",
      "a b",
      "secret",
      "a b",
      "key",
      "my-project",
      "1",
    ]);
    await googleOAuthStep.run(ctx);
    expect(fake.rejected).toEqual([
      "値を入力してください",
      "空白を含めることはできません",
      "API キーに空白を含めることはできません",
      expect.stringContaining("プロジェクト番号は数字だけ"),
    ]);
  });

  it("登録済みなら空の入力で変更せずに進める", async () => {
    const { ctx } = await setup(["", "new-secret", "key", "1"], {}, [
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
    ]);
    await googleOAuthStep.run(ctx);
    expect(ctx.answers).toEqual({ GOOGLE_CLIENT_SECRET: "new-secret" });
  });

  it("非対話モードでは渡された値を使い、質問しない", async () => {
    const { fake, ctx } = await setup([], {
      interactive: false,
      answers: {
        GOOGLE_CLIENT_ID: "id",
        GOOGLE_CLIENT_SECRET: "secret",
        googleApiKey: "key",
        googleProjectNumber: "1",
      },
    });
    await googleOAuthStep.run(ctx);
    expect(fake.questions).toEqual([]);
    expect(fake.messages.join()).toContain("リダイレクト URI");
  });

  it("非対話モードでも登録済みの Secret と設定済みの値は省略できる", async () => {
    const { ctx } = await setup([], { interactive: false }, [
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
    ]);
    const settings = { google_api_key: "key", google_project_number: "1" };
    Object.assign(ctx.config.settings, settings);
    await googleOAuthStep.run(ctx);
    expect(ctx.answers).toEqual({});
    expect(ctx.config.settings).toEqual(settings);
  });

  it.each([
    [{}, "--google-client-id または環境変数 SHEETDB_GOOGLE_CLIENT_ID"],
    [{ GOOGLE_CLIENT_ID: "id" }, "環境変数 SHEETDB_GOOGLE_CLIENT_SECRET を"],
    [
      { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "dummy value" },
      "SHEETDB_GOOGLE_CLIENT_SECRETが不正です: 空白を",
    ],
    [{ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s" }, "--google-api-key"],
    [
      { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s", googleApiKey: "k" },
      "--google-project-number",
    ],
  ])("非対話モードの不足や不正はエラーにする: %j", async (answers, message) => {
    const { ctx } = await setup([], { interactive: false, answers });
    const error = await googleOAuthStep.run(ctx).catch((e: unknown) => e);
    expect(String(error)).toContain(message);
    expect(String(error)).not.toContain("dummy value");
  });
});
