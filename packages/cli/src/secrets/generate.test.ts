import { describe, expect, it } from "vitest";
import { createFakePrompter } from "../../test/fake-prompter.ts";
import { setupContext } from "../../test/setup-context.ts";
import { ensureGeneratedSecrets } from "./generate.ts";

describe("ensureGeneratedSecrets", () => {
  it("3 つの値を生成し、Application ID とマスターキーだけを 1 回表示する", async () => {
    const fake = createFakePrompter([]);
    const ctx = await setupContext({ prompter: fake.prompter });
    ensureGeneratedSecrets(ctx);
    ensureGeneratedSecrets(ctx);

    const { APPLICATION_ID, MASTER_KEY, CONFIG_ENCRYPTION_KEY } =
      ctx.secretValues;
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
      secretValues: { APPLICATION_ID: "existing" },
    });
    ensureGeneratedSecrets(ctx);
    expect(Object.keys(ctx.secretValues)).toEqual([
      "APPLICATION_ID",
      "CONFIG_ENCRYPTION_KEY",
    ]);
    expect(ctx.secretValues.APPLICATION_ID).toBe("existing");
    expect(fake.messages).toEqual([]);
  });
});
