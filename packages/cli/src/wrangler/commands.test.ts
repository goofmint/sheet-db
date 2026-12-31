import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createFakeWrangler,
  DATABASE_ID,
  WORKERS_DEV_URL,
} from "../../test/fake-wrangler.ts";
import {
  applyMigrations,
  createDatabase,
  deployWorker,
  getAccounts,
  putSecret,
  writeSettings,
} from "./commands.ts";
import type { WranglerResult } from "./runner.ts";

async function reply(...results: Partial<WranglerResult>[]) {
  const queue = [...results];
  return createFakeWrangler(() => queue.shift());
}

describe("getAccounts", () => {
  it("アカウントを返す", async () => {
    const { wrangler } = await createFakeWrangler();
    expect(await getAccounts(wrangler)).toEqual([
      { id: "account-1", name: "Account 1" },
    ]);
  });

  it("未ログインなら wrangler login を案内する", async () => {
    const { wrangler } = await reply({
      exitCode: 1,
      stdout: '{"loggedIn":false}',
    });
    await expect(getAccounts(wrangler)).rejects.toThrow("wrangler login");
  });

  it("通信エラーなどは未ログインと区別し、色を除いた理由を示す", async () => {
    const { wrangler } = await reply({
      exitCode: 1,
      stderr: "\u001b[31mfetch failed\u001b[0m",
    });
    const error = await getAccounts(wrangler).catch((e: unknown) => e);
    expect(String(error)).toMatch(/確認できません.*\nfetch failed$/);
  });
});

describe("createDatabase", () => {
  it.each([
    ["TOML", `database_id = "${DATABASE_ID}"`],
    ["JSON", `"database_id": "${DATABASE_ID}"`],
  ])("%s の設定例から ID を読む", async (_, stdout) => {
    const fake = await reply({ stdout });
    expect(await createDatabase(fake.wrangler, "a-db")).toBe(DATABASE_ID);
    expect(fake.commands()).toEqual(["d1 create a-db"]);
  });

  it("出力から読めなければ一覧から名前の一致するものを探す", async () => {
    const other = "99999999-2222-4333-8444-555555555555";
    const { wrangler } = await reply(
      { stdout: "created" },
      {
        stdout: JSON.stringify([
          { name: "a", uuid: other },
          { name: "a-db", uuid: DATABASE_ID },
        ]),
      },
    );
    expect(await createDatabase(wrangler, "a-db")).toBe(DATABASE_ID);
  });

  it("一覧にも無ければ ID の指定方法を案内する", async () => {
    const { wrangler } = await reply({}, { stdout: "[]" });
    await expect(createDatabase(wrangler, "a-db")).rejects.toThrow(
      "d1DatabaseId",
    );
  });

  it("同名のデータベースは流用せず、ID の指定方法を案内する", async () => {
    const fake = await reply({ exitCode: 1, stderr: "already exists" });
    await expect(createDatabase(fake.wrangler, "a-db")).rejects.toThrow(
      "d1DatabaseId",
    );
    expect(fake.calls).toHaveLength(1);
  });

  it("その他の失敗では案内しない", async () => {
    const { wrangler } = await reply({ exitCode: 1, stderr: "denied" });
    await expect(createDatabase(wrangler, "a-db")).rejects.toThrow(/denied$/);
  });
});

describe("applyMigrations", () => {
  it("リモートに適用し、失敗したらエラーにする", async () => {
    const fake = await reply({}, { exitCode: 1 });
    await applyMigrations(fake.wrangler);
    expect(fake.commands()).toEqual(["d1 migrations apply DB --remote"]);
    await expect(applyMigrations(fake.wrangler)).rejects.toThrow(
      "マイグレーション",
    );
  });
});

describe("writeSettings", () => {
  it.each([
    ["成功", 0],
    ["失敗", 1],
  ])("SQL を一時ファイルで渡し、%s しても削除する", async (_, exitCode) => {
    let path = "";
    let sql = "";
    const { wrangler, calls } = await createFakeWrangler((args) => {
      path = args.at(-1) ?? "";
      sql = readFileSync(path, "utf8");
      return { exitCode };
    });
    const written = writeSettings(wrangler, { app_name: "dummy-name" });
    if (exitCode === 0) {
      await written;
    } else {
      await expect(written).rejects.toThrow("設定を D1 に書き込めません");
    }
    expect(sql).toContain("dummy-name");
    expect(JSON.stringify(calls)).not.toContain("dummy-name");
    expect(path).not.toBe("");
    expect(existsSync(dirname(path))).toBe(false);
  });
});

describe("putSecret", () => {
  it("値を標準入力だけで渡す", async () => {
    const { wrangler, calls } = await createFakeWrangler();
    await putSecret(wrangler, "app", "MASTER_KEY", "dummy-value");
    expect(calls).toEqual([
      {
        args: ["secret", "put", "MASTER_KEY", "--name", "app"],
        options: { input: "dummy-value" },
      },
    ]);
  });

  it("失敗時の出力に含まれる値を伏せる", async () => {
    const { wrangler } = await reply({
      exitCode: 1,
      stderr: "bad dummy-value",
    });
    await expect(
      putSecret(wrangler, "app", "MASTER_KEY", "dummy-value"),
    ).rejects.toThrow(/MASTER_KEY.*\nbad \*\*\*$/);
  });
});

describe("workers.dev のサブドメインが無いアカウント", () => {
  it("登録方法を案内する", async () => {
    const { wrangler } = await reply({
      exitCode: 1,
      stderr: "You need a workers.dev subdomain [code: 10063]",
    });
    await expect(
      putSecret(wrangler, "app", "MASTER_KEY", "dummy-value"),
    ).rejects.toThrow("workers/onboarding");
  });
});

describe("deployWorker", () => {
  const options = { workerName: "app", interactive: false };

  it("workers.dev の URL を返す", async () => {
    const fake = await reply({
      events: `not json\n{"type":"other"}\n${JSON.stringify({
        type: "deploy",
        version_id: "v1",
        targets: ["schedule: * * * * *", WORKERS_DEV_URL],
      })}\n`,
    });
    expect(await deployWorker(fake.wrangler, options)).toBe(WORKERS_DEV_URL);
    expect(fake.commands()).toEqual(["deploy --name app"]);
  });

  it("カスタムドメインを割り当て、その URL を返す", async () => {
    const fake = await reply({
      events: '{"type":"deploy","version_id":"v1","targets":[]}',
    });
    expect(
      await deployWorker(fake.wrangler, {
        workerName: "app",
        customDomain: "api.example.com",
        interactive: true,
      }),
    ).toBe("https://api.example.com");
    expect(fake.calls).toEqual([
      {
        args: ["deploy", "--name", "app", "--domain", "api.example.com"],
        options: { interactive: true },
      },
    ]);
  });

  it.each([
    ["イベントが無い", ""],
    ["version_id が null", '{"type":"deploy","version_id":null}'],
  ])("%sなら、カスタムドメインでも成功として扱わない", async (_, events) => {
    const { wrangler } = await reply({ events });
    await expect(
      deployWorker(wrangler, { ...options, customDomain: "api.example.com" }),
    ).rejects.toThrow("完了していません");
  });

  it("失敗、または URL が分からなければエラーにする", async () => {
    const { wrangler } = await reply(
      { exitCode: 1 },
      { events: '{"type":"deploy","version_id":"v1"}' },
    );
    await expect(deployWorker(wrangler, options)).rejects.toThrow(
      "失敗しました",
    );
    await expect(deployWorker(wrangler, options)).rejects.toThrow(
      "URL を取得できません",
    );
  });
});
