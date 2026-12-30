import { describe, expect, it } from "vitest";
import { createFakePrompter } from "../../test/fake-prompter.ts";
import { setupContext } from "../../test/setup-context.ts";
import {
  assertMasterKeyAvailable,
  ensureGeneratedSecrets,
} from "./generate.ts";

describe("ensureGeneratedSecrets", () => {
  it("3 つの値を生成し、Application ID とマスターキーだけを 1 回表示する", async () => {
    const fake = createFakePrompter([]);
    const ctx = await setupContext({ prompter: fake.prompter });
    ensureGeneratedSecrets(ctx);
    ensureGeneratedSecrets(ctx);

    const { APPLICATION_ID, MASTER_KEY, CONFIG_ENCRYPTION_KEY } = ctx.answers;
    expect(APPLICATION_ID).toMatch(/^[0-9a-f]{32}$/);
    expect(MASTER_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(CONFIG_ENCRYPTION_KEY ?? "", "base64")).toHaveLength(32);

    expect(fake.messages).toHaveLength(1);
    expect(fake.messages[0]).toContain("再表示できない");
    expect(fake.messages[0]).toContain(APPLICATION_ID);
    expect(fake.messages[0]).toContain(MASTER_KEY);
    expect(fake.messages[0]).not.toContain(CONFIG_ENCRYPTION_KEY);
  });

  it("登録済みのものと、既に値があるものは生成も表示もしない", async () => {
    const fake = createFakePrompter([]);
    const ctx = await setupContext({
      prompter: fake.prompter,
      config: { version: 1, settings: {}, secrets: ["MASTER_KEY"] },
      answers: { APPLICATION_ID: "existing" },
    });
    ensureGeneratedSecrets(ctx);
    expect(Object.keys(ctx.answers)).toEqual([
      "APPLICATION_ID",
      "CONFIG_ENCRYPTION_KEY",
    ]);
    expect(ctx.answers.APPLICATION_ID).toBe("existing");
    expect(fake.messages).toEqual([]);
  });
});

describe("assertMasterKeyAvailable", () => {
  const check = async (overrides: Parameters<typeof setupContext>[0]) => {
    assertMasterKeyAvailable(await setupContext(overrides));
  };

  it("非対話モードで未登録なら、環境変数での指定を求める", async () => {
    await expect(check({ interactive: false })).rejects.toThrow(
      "SHEETDB_MASTER_KEY",
    );
  });

  it("対話モード、登録済み、指定済みのどれかなら通す", async () => {
    const config = {
      version: 1 as const,
      settings: {},
      secrets: ["MASTER_KEY" as const],
    };
    await check({ interactive: true });
    await check({ interactive: false, config });
    await check({ interactive: false, answers: { MASTER_KEY: "dummy" } });
  });

  it("空白を含む値を拒否し、値を表示しない", async () => {
    const error = String(
      await check({ answers: { MASTER_KEY: "dummy value" } }).catch(
        (e: unknown) => e,
      ),
    );
    expect(error).toContain("空白");
    expect(error).not.toContain("dummy");
  });
});
