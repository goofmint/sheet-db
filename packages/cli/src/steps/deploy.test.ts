import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { createFakePrompter } from "../../test/fake-prompter.ts";
import {
  createFakeWrangler,
  DATABASE_ID,
  WORKERS_DEV_URL,
  WRANGLER_TOML,
} from "../../test/fake-wrangler.ts";
import { setupContext } from "../../test/setup-context.ts";
import type { ConfigDraft } from "../config/schema.ts";
import { deployStep } from "./deploy.ts";

type Handler = Parameters<typeof createFakeWrangler>[0];

async function setup(config: Partial<ConfigDraft> = {}, handler?: Handler) {
  const fake = await createFakeWrangler(handler);
  const prompter = createFakePrompter([]);
  const saved: ConfigDraft[] = [];
  const ctx = await setupContext({
    wrangler: fake.wrangler,
    prompter: prompter.prompter,
    config: {
      version: 1,
      projectName: "My App",
      workerName: "my-app",
      settings: {},
      secrets: [],
      ...config,
    },
    saveConfig: () => {
      saved.push(structuredClone(ctx.config));
      return Promise.resolve();
    },
  });
  return { ...fake, ctx, saved, messages: prompter.messages };
}

const WRITE_SETTINGS = expect.stringMatching(
  /^d1 execute DB --remote --yes --file \S+settings\.sql$/,
) as string;

describe("deployStep", () => {
  it("D1 作成・マイグレーション・設定・Secret 登録・デプロイを順に行う", async () => {
    const { ctx, commands, configPath } = await setup();
    ctx.answers.GOOGLE_CLIENT_ID = "client";
    await deployStep.run(ctx);

    expect(commands()).toEqual([
      "d1 create my-app-db",
      "d1 migrations apply DB --remote",
      WRITE_SETTINGS,
      "secret put APPLICATION_ID --name my-app",
      "secret put MASTER_KEY --name my-app",
      "secret put GOOGLE_CLIENT_ID --name my-app",
      "secret put CONFIG_ENCRYPTION_KEY --name my-app",
      "deploy --name my-app",
    ]);
    expect(ctx.config).toMatchObject({
      d1DatabaseId: DATABASE_ID,
      endpoint: WORKERS_DEV_URL,
      secrets: [
        "APPLICATION_ID",
        "MASTER_KEY",
        "GOOGLE_CLIENT_ID",
        "CONFIG_ENCRYPTION_KEY",
      ],
    });
    expect(await readFile(configPath, "utf8")).toBe(
      WRANGLER_TOML.replace(/0{8}-[0-]+/, DATABASE_ID),
    );
  });

  it("秘匿情報の値を引数にも保存する設定にも入れない", async () => {
    const { ctx, saved, calls } = await setup();
    await deployStep.run(ctx);
    const exposed = JSON.stringify([saved, calls.map(({ args }) => args)]);
    const values = Object.values(ctx.answers);
    expect(values).toHaveLength(3);
    for (const value of values) {
      expect(exposed).not.toContain(value);
      expect(calls.some(({ options }) => options.input === value)).toBe(true);
    }
  });

  it("作成済みの D1 と登録済みの Secret は作り直さない", async () => {
    const { ctx, commands, configPath } = await setup({
      d1DatabaseId: DATABASE_ID,
      secrets: ["APPLICATION_ID", "MASTER_KEY", "CONFIG_ENCRYPTION_KEY"],
    });
    await deployStep.run(ctx);
    expect(commands()).toEqual([
      "d1 migrations apply DB --remote",
      WRITE_SETTINGS,
      "deploy --name my-app",
    ]);
    expect(await readFile(configPath, "utf8")).toContain(DATABASE_ID);
  });

  it("登録済みでも新しい値が入力されていれば登録し直す", async () => {
    const { ctx, commands } = await setup({ secrets: ["GOOGLE_CLIENT_ID"] });
    ctx.answers.GOOGLE_CLIENT_ID = "new";
    await deployStep.run(ctx);
    expect(commands()).toContain("secret put GOOGLE_CLIENT_ID --name my-app");
    expect(
      ctx.config.secrets.filter((name) => name === "GOOGLE_CLIENT_ID"),
    ).toHaveLength(1);
  });

  it("設定を書き込めなければ、Secret の登録より前に止まる", async () => {
    const { ctx, commands, saved } = await setup({}, (args) =>
      args[1] === "execute" ? { exitCode: 1 } : undefined,
    );
    await expect(deployStep.run(ctx)).rejects.toThrow("設定を D1 に");
    expect(commands().at(-1)).toEqual(WRITE_SETTINGS);
    expect(saved.at(-1)).toMatchObject({ d1DatabaseId: DATABASE_ID });
  });

  it("失敗したら後続を実行せず、そこまでの結果を保存しておく", async () => {
    const { ctx, commands, saved } = await setup({}, (args) =>
      args[2] === "MASTER_KEY" ? { exitCode: 1 } : undefined,
    );
    await expect(deployStep.run(ctx)).rejects.toThrow("MASTER_KEY");
    expect(commands().at(-1)).toContain("MASTER_KEY");
    expect(saved.at(-1)).toMatchObject({
      d1DatabaseId: DATABASE_ID,
      secrets: ["APPLICATION_ID"],
    });
  });

  it("Worker 名が無ければ何もしない", async () => {
    const { ctx, calls } = await setup();
    delete ctx.config.workerName;
    await expect(deployStep.run(ctx)).rejects.toThrow("Worker 名");
    expect(calls).toEqual([]);
  });
});
