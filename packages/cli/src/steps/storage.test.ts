import { describe, expect, it, vi } from "vitest";
import { createFakePrompter } from "../../test/fake-prompter.ts";
import { setupContext } from "../../test/setup-context.ts";
import type { SheetDbConfig } from "../config/schema.ts";
import type { SetupContext } from "./step.ts";
import { storageStep } from "./storage.ts";

const R2_ENDPOINT = "https://account.r2.cloudflarestorage.com";
const KEYS = {
  S3_ACCESS_KEY_ID: "dummy-key-id",
  S3_SECRET_ACCESS_KEY: "dummy-secret",
};

async function setup(
  replies: (string | boolean)[],
  settings: SheetDbConfig["settings"] = {},
  overrides: Partial<SetupContext> = {},
) {
  const fake = createFakePrompter(replies);
  const password = vi.spyOn(fake.prompter, "password");
  const ctx = await setupContext({
    prompter: fake.prompter,
    config: { version: 1, settings, secrets: [] },
    ...overrides,
  });
  return { fake, password, ctx };
}

describe("storageStep（対話）", () => {
  it("R2 の準備を案内し、鍵は非表示で受け取ってメモリにだけ残す", async () => {
    const { fake, password, ctx } = await setup([
      "s3",
      true,
      "files",
      R2_ENDPOINT,
      "auto",
      "https://files.example.com",
      "dummy-key-id",
      "dummy-secret",
    ]);
    await storageStep.run(ctx);

    expect(ctx.config).toEqual({
      version: 1,
      settings: {
        storage_provider: "s3",
        s3_bucket: "files",
        s3_endpoint: R2_ENDPOINT,
        s3_region: "auto",
        s3_public_base_url: "https://files.example.com",
      },
      secrets: [],
    });
    expect(ctx.answers).toEqual(KEYS);
    expect(password).toHaveBeenCalledTimes(2);
    const messages = fake.messages.join();
    expect(messages).toContain("wrangler r2 bucket create");
    expect(messages).toContain("S3 API トークン");
    expect(messages).not.toContain("dummy-");
    expect(fake.questions[4]?.initialValue).toBe("auto");
  });

  it("R2 では不正なエンドポイントと配信 URL を聞き直す", async () => {
    const { fake, ctx } = await setup([
      "s3",
      true,
      "a/b",
      "files",
      "https://s3.example.com",
      `${R2_ENDPOINT}/files`,
      "https://user:dummy@account.r2.cloudflarestorage.com",
      R2_ENDPOINT,
      "auto",
      "",
      R2_ENDPOINT,
      "https://files.example.com",
      "id",
      "secret",
    ]);
    await storageStep.run(ctx);
    expect(fake.rejected).toHaveLength(6);
    expect(fake.rejected.join()).not.toContain("dummy");
    expect(fake.queue).toEqual([]);
  });

  it("R2 以外では案内を出さず、配信 URL を省略できる", async () => {
    const { fake, ctx } = await setup([
      "s3",
      false,
      "files",
      "http://localhost:9000",
      "us-east-1",
      "",
      "id",
      "secret",
    ]);
    await storageStep.run(ctx);
    expect(fake.messages).toEqual([]);
    expect(ctx.config.settings).toEqual({
      storage_provider: "s3",
      s3_bucket: "files",
      s3_endpoint: "http://localhost:9000",
      s3_region: "us-east-1",
    });
  });

  it("R2 から切り替えたら、前の接続先を初期値にしない", async () => {
    const { fake, ctx } = await setup(
      ["s3", false, "files", "https://s3.example.com", "r", "", "id", "secret"],
      {
        s3_bucket: "files",
        s3_endpoint: R2_ENDPOINT,
        s3_region: "auto",
        s3_public_base_url: "https://files.example.com",
      },
    );
    await storageStep.run(ctx);
    expect(fake.questions.map((q) => q.initialValue)).toEqual([
      "s3",
      true,
      "files",
      undefined,
      undefined,
      "",
      undefined,
      undefined,
    ]);
    expect(ctx.config.settings).not.toHaveProperty("s3_public_base_url");
  });

  it("Google Drive では接続先を質問せず、S3 の鍵を渡さない", async () => {
    const { fake, ctx } = await setup(
      ["google_drive"],
      {},
      { answers: { ...KEYS } },
    );
    await storageStep.run(ctx);
    expect(ctx.config.settings).toEqual({ storage_provider: "google_drive" });
    expect(ctx.answers).toEqual({});
    expect(fake.messages.join()).toContain("Web 画面");
  });
});

describe("storageStep（--yes）", () => {
  const run = async (
    answers: SetupContext["answers"],
    settings?: SheetDbConfig["settings"],
  ) => {
    const { ctx } = await setup([], settings, { interactive: false, answers });
    await storageStep.run(ctx);
    return ctx;
  };
  const target = {
    s3Bucket: "files",
    s3PublicBaseUrl: "https://files.example.com",
    ...KEYS,
  };

  it("エンドポイントから R2 を判定し、リージョンを auto にする", async () => {
    const ctx = await run({ ...target, s3Endpoint: R2_ENDPOINT });
    expect(ctx.config.settings.s3_region).toBe("auto");
    expect(ctx.answers).toMatchObject(KEYS);
  });

  it("既存の設定を引き継ぐ", async () => {
    const settings = {
      storage_provider: "s3" as const,
      s3_bucket: "files",
      s3_endpoint: "https://s3.example.com",
      s3_region: "ap-northeast-1",
      s3_public_base_url: "https://files.example.com",
    };
    const ctx = await run({ ...KEYS }, structuredClone(settings));
    expect(ctx.config.settings).toEqual(settings);
  });

  it("エンドポイントだけが無い設定では、ほかの接続先の値を引き継ぐ", async () => {
    const settings = {
      s3_bucket: "files",
      s3_region: "ap-northeast-1",
      s3_public_base_url: "https://files.example.com",
    };
    const endpoint = "https://s3.example.com";
    const ctx = await run({ ...KEYS, s3Endpoint: endpoint }, { ...settings });
    expect(ctx.config.settings).toEqual({
      ...settings,
      storage_provider: "s3",
      s3_endpoint: endpoint,
    });
  });

  it("R2 を使わないと答えても、R2 のエンドポイントは受け付けない", async () => {
    await expect(
      run({ ...target, useR2: "false", s3Endpoint: `${R2_ENDPOINT}/files` }),
    ).rejects.toThrow("--use-r2 true");
  });

  it.each([
    ["バケット名", { ...KEYS }, "--s3-bucket"],
    ["エンドポイント", { ...target }, "--s3-endpoint"],
    [
      "R2 以外のリージョン",
      { ...target, s3Endpoint: "https://s3.example.com" },
      "--s3-region",
    ],
    [
      "R2 の配信 URL",
      { s3Bucket: "files", s3Endpoint: R2_ENDPOINT },
      "--s3-public-base-url",
    ],
    [
      "鍵",
      {
        s3Bucket: "files",
        s3Endpoint: R2_ENDPOINT,
        s3PublicBaseUrl: "https://files.example.com",
      },
      "環境変数 SHEETDB_S3_ACCESS_KEY_ID を",
    ],
  ])("%s が無ければエラーにする", async (_, answers, message) => {
    await expect(run(answers)).rejects.toThrow(message);
  });
});
