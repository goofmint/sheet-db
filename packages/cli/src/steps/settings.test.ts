import { describe, expect, it } from "vitest";
import { createFakePrompter } from "../../test/fake-prompter.ts";
import { CACHE_TTL_MESSAGE, type SheetDbConfig } from "../config/schema.ts";
import { settingsStep } from "./settings.ts";
import type { SetupContext } from "./step.ts";

type Settings = SheetDbConfig["settings"];

const FULL: Settings = {
  auth0_domain: "tenant.us.auth0.com",
  auth0_client_id: "client",
  cache_ttl_seconds: 60,
  allow_create_sheet_via_api: false,
  allow_add_column_via_api: false,
  email_from: "noreply@example.com",
  app_name: "My App",
  public_url: "https://example.com/parse",
  verify_user_emails: true,
};

const DEFAULTS: Settings = {
  cache_ttl_seconds: 1800,
  allow_create_sheet_via_api: true,
  allow_add_column_via_api: true,
  verify_user_emails: false,
};

function context(overrides: Partial<SetupContext>, settings: Settings = {}) {
  const ctx: SetupContext = {
    interactive: false,
    prompter: createFakePrompter([]).prompter,
    answers: {},
    config: { version: 1, settings: { ...settings }, secrets: [] },
    saveConfig: () => Promise.resolve(),
    ...overrides,
  };
  return ctx;
}

async function interact(replies: (string | boolean)[], settings?: Settings) {
  const fake = createFakePrompter(replies);
  const ctx = context({ interactive: true, prompter: fake.prompter }, settings);
  await settingsStep.run(ctx);
  expect(fake.queue).toEqual([]);
  return { fake, settings: ctx.config.settings };
}

async function runYes(answers: SetupContext["answers"], settings?: Settings) {
  const ctx = context({ answers }, settings);
  await settingsStep.run(ctx);
  return ctx.config.settings;
}

describe("settingsStep（対話）", () => {
  it("すべての項目を設定できる", async () => {
    const { settings } = await interact([
      "Tenant.us.auth0.com",
      "client",
      "60",
      false,
      false,
      "noreply@example.com",
      "My App",
      "https://example.com/parse",
      true,
    ]);
    expect(settings).toEqual(FULL);
  });

  it("空の回答で既存の値を消し、送れなくなるメール確認も無効にする", async () => {
    const { settings } = await interact(
      ["", "1800", true, true, "", "", ""],
      FULL,
    );
    expect(settings).toEqual(DEFAULTS);
  });

  it("不正な値は聞き直す", async () => {
    const { fake } = await interact([
      "https://tenant.us.auth0.com",
      "tenant.us.auth0.com",
      "",
      "client",
      "1.5",
      "59",
      "86401",
      "60",
      true,
      true,
      "App <noreply@example.com>",
      "noreply@example.com",
      "a\nb",
      "App",
      "https://example.com/parse?token=dummy",
      "https://example.com/parse",
      false,
    ]);
    expect(fake.rejected).toHaveLength(8);
    expect(
      fake.rejected.filter((reason) => reason === CACHE_TTL_MESSAGE),
    ).toHaveLength(3);
    expect(fake.rejected.join()).not.toContain("dummy");
  });
});

describe("settingsStep（--yes）", () => {
  it("未指定なら既定値を使い、任意の項目は設定しない", async () => {
    expect(await runYes({})).toEqual(DEFAULTS);
  });

  it("既存の設定を引き継ぐ", async () => {
    expect(await runYes({}, FULL)).toEqual(FULL);
  });

  it("空文字を渡すと設定を消す", async () => {
    const settings = await runYes({ auth0Domain: "", appName: "" }, FULL);
    expect(settings).not.toHaveProperty("auth0_domain");
    expect(settings).not.toHaveProperty("auth0_client_id");
    expect(settings).not.toHaveProperty("app_name");
  });

  it.each<[string, SetupContext["answers"], string]>([
    [
      "Client ID の無い Auth0",
      { auth0Domain: "tenant.us.auth0.com" },
      "--auth0-client-id",
    ],
    ["ドメインの無い Auth0", { auth0ClientId: "client" }, "--auth0-domain"],
    ["送信できないメール確認", { verifyUserEmails: "true" }, "--email-from"],
    ["不正な公開 URL", { publicUrl: "example.com" }, "--public-url"],
  ])("%s はエラーにする", async (_, answers, message) => {
    await expect(runYes(answers)).rejects.toThrow(message);
  });
});
