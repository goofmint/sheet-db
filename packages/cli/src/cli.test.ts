import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { createFakeHost } from "../test/fake-host.ts";
import { createFakePrompter } from "../test/fake-prompter.ts";
import {
  createFakeWrangler,
  DATABASE_ID,
  WORKERS_DEV_URL,
} from "../test/fake-wrangler.ts";
import { tempDir } from "../test/temp-dir.ts";
import { run, type CliEnvironment } from "./cli.ts";
import { init } from "./commands/init.ts";
import { CancelledError } from "./errors.ts";

const FILE = "sheetdb.config.json";

/** `--yes` で必須になる項目のうち、テストの対象でないもの。 */
const REQUIRED_ENV = {
  SHEETDB_STORAGE_PROVIDER: "google_drive",
  SHEETDB_MASTER_KEY: "dummy-master-key",
  SHEETDB_GOOGLE_CLIENT_ID: "dummy-client-id",
  SHEETDB_GOOGLE_CLIENT_SECRET: "dummy-client-secret",
  SHEETDB_GOOGLE_API_KEY: "browser-key",
  SHEETDB_GOOGLE_PROJECT_NUMBER: "123456",
};

async function harness(cwd: string, overrides: Partial<CliEnvironment> = {}) {
  const { wrangler, commands } = await createFakeWrangler();
  const out: string[] = [];
  const err: string[] = [];
  const environment: CliEnvironment = {
    cwd,
    env: REQUIRED_ENV,
    isTTY: false,
    stdout: (line) => void out.push(line),
    stderr: (line) => void err.push(line),
    createPrompter: () => createFakePrompter([]).prompter,
    createWrangler: () => wrangler,
    host: createFakeHost().host,
    ...overrides,
  };
  return {
    commands,
    out,
    err,
    run: (...argv: string[]) => run(argv, environment),
  };
}

async function load(dir: string, file = FILE): Promise<unknown> {
  return JSON.parse(await readFile(join(dir, file), "utf8"));
}

describe("ヘルプとバージョン", () => {
  it.each([[["--help"]], [["-h"]], [["init", "--help"]], [[]]])(
    "%j でヘルプを表示する",
    async (argv) => {
      const cli = await harness("/");
      expect(await cli.run(...argv)).toBe(0);
      expect(cli.out.join()).toContain("--project-name");
      expect(cli.out.join()).toContain("SHEETDB_PROJECT_NAME");
      expect(cli.out.join()).toContain("SHEETDB_GOOGLE_CLIENT_SECRET");
      expect(cli.out.join()).not.toContain("--google-client-secret");
    },
  );

  it("--version でバージョンを表示する", async () => {
    const cli = await harness("/");
    expect(await cli.run("--version")).toBe(0);
    expect(cli.out).toEqual([packageJson.version]);
  });
});

describe("不正な引数", () => {
  it.each([[["unknown"]], [["init", "extra"]], [["init", "--unknown"]]])(
    "%j は終了コード 1",
    async (argv) => {
      const cli = await harness("/");
      expect(await cli.run(...argv)).toBe(1);
      expect(cli.err.join()).toContain("--help");
    },
  );

  it("未知のオプションの値を表示しない", async () => {
    const cli = await harness("/");
    expect(await cli.run("init", "--master-key=dummy-value")).toBe(1);
    expect(cli.err.join()).not.toContain("dummy-value");
  });
});

describe("init --yes", () => {
  it("既定値で補って保存する", async () => {
    const dir = await tempDir();
    const cli = await harness(dir);
    expect(await cli.run("init", "--yes", "--project-name", "My App")).toBe(0);
    expect(await load(dir)).toEqual({
      version: 1,
      projectName: "My App",
      workerName: "my-app",
      d1DatabaseId: DATABASE_ID,
      endpoint: WORKERS_DEV_URL,
      settings: {
        storage_provider: "google_drive",
        cache_ttl_seconds: 1800,
        allow_create_sheet_via_api: true,
        google_api_key: "browser-key",
        google_project_number: "123456",
        allow_add_column_via_api: true,
        verify_user_emails: false,
      },
      secrets: [
        "APPLICATION_ID",
        "MASTER_KEY",
        "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_SECRET",
        "CONFIG_ENCRYPTION_KEY",
      ],
    });
    expect(cli.commands().at(0)).toBe("whoami --json");
    expect(cli.commands().at(-1)).toBe("deploy --name my-app");
    expect(cli.out.join()).toContain("Google 連携は行っていません");
    expect(cli.out.join()).not.toContain("dummy-");
  });

  it("マスターキーが無ければ、D1 を作る前に止まる", async () => {
    const dir = await tempDir();
    const cli = await harness(dir, {
      env: { ...REQUIRED_ENV, SHEETDB_MASTER_KEY: "" },
    });
    expect(await cli.run("init", "--yes", "--project-name", "a")).toBe(1);
    expect(cli.err.join()).toContain("SHEETDB_MASTER_KEY");
    expect(cli.commands()).toEqual(["whoami --json"]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("環境変数と --config を使う", async () => {
    const dir = await tempDir();
    const cli = await harness(dir, {
      env: {
        ...REQUIRED_ENV,
        SHEETDB_PROJECT_NAME: "env",
        SHEETDB_CUSTOM_DOMAIN: "API.example.com",
        SHEETDB_ALLOW_CREATE_SHEET: "false",
      },
    });
    expect(await cli.run("init", "-y", "--config", "other.json")).toBe(0);
    expect(await readdir(dir)).toEqual(["other.json"]);
    expect(await load(dir, "other.json")).toMatchObject({
      projectName: "env",
      customDomain: "api.example.com",
      settings: { allow_create_sheet_via_api: false },
    });
  });

  it.each([
    ["必須項目の不足", [], "--project-name"],
    [
      "不正な値",
      ["--project-name", "a", "--cache-ttl-seconds", "1h"],
      "--cache-ttl-seconds",
    ],
  ])("%s はエラーにし、ファイルを作らない", async (_, argv, message) => {
    const dir = await tempDir();
    const cli = await harness(dir);
    expect(await cli.run("init", "--yes", ...argv)).toBe(1);
    expect(cli.err.join()).toContain(message);
    expect(await readdir(dir)).toEqual([]);
  });

  it("既存のファイルは --force のときだけ、現在の値を引き継いで更新する", async () => {
    const dir = await tempDir();
    const cli = await harness(dir);
    await cli.run("init", "--yes", "--project-name", "a", "--worker-name", "w");
    const before = await load(dir);

    expect(await cli.run("init", "--yes", "--project-name", "b")).toBe(1);
    expect(cli.err.join()).toContain("--force");
    expect(await load(dir)).toEqual(before);

    expect(
      await cli.run("init", "--yes", "--force", "--project-name", "b"),
    ).toBe(0);
    expect(await load(dir)).toMatchObject({
      projectName: "b",
      workerName: "w",
    });
  });
});

describe("init（対話）", () => {
  it("端末でなければ --yes を案内する", async () => {
    const cli = await harness("/");
    expect(await cli.run("init")).toBe(1);
    expect(cli.err.join()).toContain("--yes");
  });

  it("回答を保存する", async () => {
    const dir = await tempDir();
    const { prompter } = createFakePrompter([
      "App",
      "app",
      "",
      "",
      "90",
      true,
      true,
      "",
      "",
      "",
    ]);
    const cli = await harness(dir, {
      isTTY: true,
      createPrompter: () => prompter,
    });
    expect(await cli.run("init")).toBe(0);
    expect(await load(dir)).toMatchObject({
      projectName: "App",
      settings: { cache_ttl_seconds: 90 },
    });
  });

  it("中断したら終了コード 130 で、ファイルを作らない", async () => {
    const dir = await tempDir();
    const prompter = {
      ...createFakePrompter([]).prompter,
      text: () => Promise.reject(new CancelledError()),
    };
    const cli = await harness(dir, {
      isTTY: true,
      createPrompter: () => prompter,
    });
    expect(await cli.run("init")).toBe(130);
    expect(await readdir(dir)).toEqual([]);
  });

  it("既存のファイルは確認してから更新する", async () => {
    const dir = await tempDir();
    await (await harness(dir)).run("init", "--yes", "--project-name", "a");
    const answers = ["b", "a", "", "", "90", true, true, "", "", "", false];

    const declined = createFakePrompter([false]);
    const no = await harness(dir, {
      isTTY: true,
      createPrompter: () => declined.prompter,
    });
    expect(await no.run("init")).toBe(130);
    expect(await load(dir)).toMatchObject({ projectName: "a" });

    const accepted = createFakePrompter([true, ...answers]);
    const yes = await harness(dir, {
      isTTY: true,
      createPrompter: () => accepted.prompter,
    });
    expect(await yes.run("init")).toBe(0);
    expect(await load(dir)).toMatchObject({ projectName: "b" });
  });
});

describe("エラー処理", () => {
  it("想定外の例外はメッセージを表示しない", async () => {
    const cli = await harness(await tempDir(), {
      isTTY: true,
      createPrompter: () => {
        throw new TypeError("dummy-value");
      },
    });
    expect(await cli.run("init")).toBe(1);
    expect(cli.err).toEqual(["予期しないエラーが発生しました（TypeError）。"]);
  });

  it("ステップが途中で保存した設定は、後のステップが失敗しても残る", async () => {
    const dir = await tempDir();
    const after = vi.fn();
    await expect(
      init({
        cwd: dir,
        interactive: false,
        force: false,
        answers: {},
        prompter: createFakePrompter([]).prompter,
        wrangler: (await createFakeWrangler()).wrangler,
        host: createFakeHost().host,
        steps: [
          {
            id: "save",
            async run({ config, saveConfig }) {
              config.projectName = "a";
              config.workerName = "a";
              await saveConfig();
              config.secrets.push("MASTER_KEY");
              await saveConfig();
            },
          },
          { id: "fail", run: () => Promise.reject(new Error("失敗")) },
          { id: "after", run: after },
        ],
      }),
    ).rejects.toThrow("失敗");
    expect(await load(dir)).toMatchObject({ secrets: ["MASTER_KEY"] });
    expect(after).not.toHaveBeenCalled();
  });

  it("壊れた設定ファイルは --force でも上書きしない", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, FILE), "{");
    const cli = await harness(dir);
    expect(
      await cli.run("init", "--yes", "--force", "--project-name", "a"),
    ).toBe(1);
    expect(await readFile(join(dir, FILE), "utf8")).toBe("{");
  });
});
