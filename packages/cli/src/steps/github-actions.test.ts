import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeHost, json, type Reply } from "../../test/fake-host.ts";
import { createFakePrompter } from "../../test/fake-prompter.ts";
import { createFakeWrangler } from "../../test/fake-wrangler.ts";
import { setupContext } from "../../test/setup-context.ts";
import type { ConfigDraft } from "../config/schema.ts";
import { CancelledError } from "../errors.ts";
import type { Answers } from "../options.ts";
import { githubActionsStep } from "./github-actions.ts";

const TOKEN = "cfut_dummy-token";
const ACCOUNT_ID = "account-1";
const AUTH = "gh auth status --active --hostname github.com";
const SET_ACCOUNT =
  "gh secret set CLOUDFLARE_ACCOUNT_ID --repo github.com/me/app";
const SET_TOKEN = "gh secret set CLOUDFLARE_API_TOKEN --repo github.com/me/app";
const ORIGIN = "origin\thttps://github.com/me/app.git (push)\n";

const active = () => json({ success: true, result: { status: "active" } });
const invalid = () =>
  json(
    { success: false, errors: [{ code: 1000, message: "Invalid API Token" }] },
    401,
  );

interface SetupOptions {
  inputs?: (string | boolean)[];
  replies?: Reply[];
  answers?: Answers;
  interactive?: boolean;
  config?: Partial<ConfigDraft>;
  remotes?: string;
  /** コマンドごとの応答。`undefined` はコマンドが無いことを表す。 */
  results?: Record<string, { exitCode: number; stderr?: string } | undefined>;
  accounts?: { id: string; name: string }[];
}

async function setup({
  inputs = [],
  replies = [active()],
  answers = {},
  interactive = true,
  config = {},
  remotes = ORIGIN,
  results = {},
  accounts = [{ id: ACCOUNT_ID, name: "One" }],
}: SetupOptions = {}) {
  const prompter = createFakePrompter(inputs);
  const fake = createFakeHost(replies, true, (command) => {
    if (command in results) {
      return results[command];
    }
    return command === "git remote -v" ? { stdout: remotes } : {};
  });
  const { wrangler } = await createFakeWrangler(() => ({
    stdout: JSON.stringify({ loggedIn: true, accounts }),
  }));
  const saved: ConfigDraft[] = [];
  const ctx = await setupContext({
    interactive,
    cwd: "/work",
    prompter: prompter.prompter,
    answers,
    host: fake.host,
    wrangler,
    config: { version: 1, settings: {}, secrets: [], ...config },
    saveConfig: () => {
      saved.push(structuredClone(ctx.config));
      return Promise.resolve();
    },
  });
  return {
    ...prompter,
    ...fake,
    ctx,
    saved,
    executed: () => fake.commands.map(({ command }) => command),
    output: () => prompter.messages.join("\n"),
  };
}

beforeEach(() => void vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", undefined));
afterEach(() => void vi.unstubAllEnvs());

describe("githubActionsStep", () => {
  it("トークンを確認してから 2 つの secrets を登録し、フラグだけを保存する", async () => {
    const t = await setup({ inputs: [true, ` ${TOKEN} `] });
    await githubActionsStep.run(t.ctx);

    expect(t.requests).toHaveLength(1);
    expect(t.executed()).toEqual([
      "git remote -v",
      AUTH,
      SET_ACCOUNT,
      SET_TOKEN,
    ]);
    expect(t.commands.slice(2).map(({ options }) => options)).toEqual([
      { cwd: "/work", input: ACCOUNT_ID },
      { cwd: "/work", input: TOKEN },
    ]);
    expect(t.questions[0]).toMatchObject({
      message: expect.stringContaining("me/app") as string,
      initialValue: false,
    });
    expect(t.saved.at(-1)).toEqual({
      version: 1,
      settings: {},
      secrets: [],
      githubActionsSecrets: true,
    });
    expect(t.output()).toContain(
      "https://dash.cloudflare.com/profile/api-tokens",
    );
    expect(t.output()).toContain("D1 / Edit");
    expect(t.output()).not.toContain("DNS");
    expect(t.output()).not.toContain(TOKEN);
    expect(t.output()).not.toContain(ACCOUNT_ID);
    expect(t.ctx.answers).toEqual({});
  });

  it("カスタムドメインがあれば、ゾーンの権限も案内する", async () => {
    const t = await setup({
      inputs: [true, ""],
      config: { customDomain: "api.example.com" },
    });
    await githubActionsStep.run(t.ctx);
    expect(t.output()).toContain("Workers Routes / Edit");
    expect(t.output()).toContain("DNS / Edit");
  });

  it("無効なトークンは理由を示して登録せず、入力し直せる", async () => {
    const t = await setup({
      inputs: [true, "a b", "cfut_dummy-bad", TOKEN],
      replies: [invalid(), active()],
    });
    await githubActionsStep.run(t.ctx);
    expect(t.rejected).toHaveLength(1);
    expect(t.output()).toContain("Invalid API Token");
    expect(t.output()).not.toContain("dummy-");
    expect(
      t.commands.flatMap(({ options }) => options.input ?? []),
    ).not.toContain("cfut_dummy-bad");
    expect(t.ctx.config.githubActionsSecrets).toBe(true);
  });

  it("空の入力なら登録せずに続ける", async () => {
    const t = await setup({
      inputs: [true, "cfut_dummy-bad", ""],
      replies: [invalid()],
    });
    await githubActionsStep.run(t.ctx);
    expect(t.executed()).toEqual(["git remote -v", AUTH]);
    expect(t.messages.at(-1)).toContain("登録していません");
    expect(t.saved).toEqual([]);
  });

  it("断れば何も登録しない", async () => {
    const t = await setup({ inputs: [false] });
    await githubActionsStep.run(t.ctx);
    expect(t.executed()).toEqual(["git remote -v", AUTH]);
    expect(t.messages).toEqual([]);
    expect(t.saved).toEqual([]);
  });

  it("GitHub の remote が複数あれば選んでもらう", async () => {
    const t = await setup({
      inputs: [true, "org/app", TOKEN],
      remotes: `upstream\thttps://github.com/org/app (push)\n${ORIGIN}`,
    });
    await githubActionsStep.run(t.ctx);
    expect(t.questions[0]?.message).toContain("me/app、org/app");
    expect(t.questions[1]).toMatchObject({
      initialValue: "me/app",
      options: [
        { value: "me/app", label: "me/app（origin）" },
        { value: "org/app", label: "org/app（upstream）" },
      ],
    });
    expect(t.executed().slice(-2)).toEqual([
      "gh secret set CLOUDFLARE_ACCOUNT_ID --repo github.com/org/app",
      "gh secret set CLOUDFLARE_API_TOKEN --repo github.com/org/app",
    ]);
  });

  it.each([
    [
      "gh が無い",
      { results: { [AUTH]: undefined } },
      "--repo github.com/me/app",
    ],
    ["未ログイン", { results: { [AUTH]: { exitCode: 1 } } }, "gh auth login"],
    [
      "GitHub の remote が無い",
      { remotes: "" },
      "--repo github.com/<owner>/<repo>",
    ],
  ])(
    "%s なら、手で登録する方法を示して続ける",
    async (_, options, expected) => {
      const t = await setup(options);
      await githubActionsStep.run(t.ctx);
      expect(t.output()).toContain("gh secret set CLOUDFLARE_API_TOKEN");
      expect(t.output()).toContain("gh secret set CLOUDFLARE_ACCOUNT_ID");
      expect(t.output()).toContain(expected);
      expect(t.output()).not.toContain(ACCOUNT_ID);
      expect(t.questions).toEqual([]);
      expect(t.saved).toEqual([]);
    },
  );

  it("登録に失敗しても続け、途中までなら登録済みにしない", async () => {
    const t = await setup({
      inputs: [TOKEN],
      answers: { githubActionsSecrets: "true" },
      config: { githubActionsSecrets: true },
      results: { [SET_TOKEN]: { exitCode: 1, stderr: `HTTP 403 ${TOKEN}` } },
    });
    await githubActionsStep.run(t.ctx);
    expect(t.executed()).toContain(SET_ACCOUNT);
    expect(t.output()).toContain("HTTP 403 ***");
    expect(t.output()).toContain("--repo github.com/me/app");
    expect(t.saved).toEqual([{ version: 1, settings: {}, secrets: [] }]);
  });

  it("アカウントが決まらなければ、トークンを尋ねずに続ける", async () => {
    const t = await setup({ inputs: [true], accounts: [] });
    await githubActionsStep.run(t.ctx);
    expect(t.output()).toContain("アカウント ID が分かりません");
    expect(t.requests).toEqual([]);
  });

  it("中断はそのまま伝える", async () => {
    const t = await setup({ inputs: [true] });
    t.ctx.prompter.password = () => Promise.reject(new CancelledError());
    await expect(githubActionsStep.run(t.ctx)).rejects.toBeInstanceOf(
      CancelledError,
    );
  });
});

describe("再実行と --yes", () => {
  it.each([
    ["登録済み", { config: { githubActionsSecrets: true } }],
    ["false の指定", { answers: { githubActionsSecrets: "false" } }],
    ["--yes", { interactive: false }],
  ])("%s なら何もしない", async (_, options) => {
    const t = await setup(options);
    await githubActionsStep.run(t.ctx);
    expect([t.executed(), t.questions, t.messages]).toEqual([[], [], []]);
  });

  it("true を指定すれば、登録済みでも確認せずに登録し直す", async () => {
    const t = await setup({
      inputs: [TOKEN],
      answers: { githubActionsSecrets: "true" },
      config: { githubActionsSecrets: true },
    });
    await githubActionsStep.run(t.ctx);
    expect(t.questions).toHaveLength(1);
    expect(t.executed().at(-1)).toBe(SET_TOKEN);
    expect(t.ctx.config.githubActionsSecrets).toBe(true);
  });

  it("--yes で true を指定したら、登録しないことを知らせる", async () => {
    const t = await setup({
      interactive: false,
      answers: { githubActionsSecrets: "true" },
    });
    await githubActionsStep.run(t.ctx);
    expect(t.executed()).toEqual([]);
    expect(t.output()).toContain("対話モード");
  });
});
