import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DATABASE_ID } from "../../test/fake-wrangler.ts";
import { tempDir } from "../../test/temp-dir.ts";
import {
  findAccountId,
  readDatabaseId,
  rateLimitNamespaceId,
  readWranglerConfig,
  replaceDatabaseId,
  updateWranglerConfig,
} from "./config-file.ts";

const ZERO = "00000000-0000-0000-0000-000000000000";

describe("replaceDatabaseId", () => {
  it("DB の database_id だけを置き換え、コメントや改行コードを保つ", () => {
    const toml = [
      "# database_id = ''",
      "[[d1_databases]]",
      'binding = "OTHER"',
      `database_id = "${ZERO}"`,
      "",
      "[[ d1_databases ]] # main",
      `database_id = '${ZERO}' # comment`,
      'binding = "DB"',
      "",
      "[vars]",
      `database_id = "${ZERO}"`,
    ].join("\r\n");
    expect(replaceDatabaseId(toml, DATABASE_ID)).toBe(
      toml.replace(`'${ZERO}' # comment`, `"${DATABASE_ID}" # comment`),
    );
  });

  it("実際の packages/server/wrangler.toml を書き換えられる", async () => {
    const toml = await readFile(
      new URL("../../../server/wrangler.toml", import.meta.url),
      "utf8",
    );
    expect(replaceDatabaseId(toml, DATABASE_ID)).toContain(
      `database_id = "${DATABASE_ID}"`,
    );
  });

  it.each([
    ["ブロックが無い", 'name = "a"'],
    ["DB 以外だけ", `[[d1_databases]]\nbinding = "X"\ndatabase_id = "a"`],
  ])("%s なら undefined", (_, toml) => {
    expect(replaceDatabaseId(toml, DATABASE_ID)).toBeUndefined();
  });
});

describe("書き換えられない形式の値", () => {
  const database = `[[d1_databases]]\nbinding = "DB"\ndatabase_id = `;
  const limiter = `[[ratelimits]]\nname = "RATE_LIMITER"\nnamespace_id = `;

  it.each([
    ["database_id", `${database}"""${ZERO}"""`],
    ["database_id", `${database}"""${ZERO}""" # database_id = "${ZERO}"`],
    ["namespace_id", `${database}"${ZERO}"\n${limiter}"""1001"""`],
    ["database_id", '[[d1_databases]]\nbinding = "DB"'],
    [
      "namespace_id",
      `${database}"${ZERO}"\n[[ratelimits]]\nname = "RATE_LIMITER"`,
    ],
  ])("%s は黙って残さず、ファイルを変えずにエラーにする", async (key, toml) => {
    const path = join(await tempDir(), "wrangler.toml");
    await writeFile(path, toml);
    await expect(
      updateWranglerConfig(path, { databaseId: DATABASE_ID, workerName: "a" }),
    ).rejects.toThrow(key);
    expect(await readFile(path, "utf8")).toBe(toml);
  });
});

describe("引用符付きのキー", () => {
  it.each(['"', "'"])("%s で囲まれていても書き換える", async (q) => {
    const toml = (databaseId: string, namespaceId: string) =>
      [
        `[[${q}d1_databases${q}]]`,
        `${q}binding${q} = "DB"`,
        `${q}database_id${q} = "${databaseId}"`,
        `[[${q}ratelimits${q}]]`,
        `${q}name${q} = "RATE_LIMITER"`,
        `${q}namespace_id${q} = "${namespaceId}"`,
      ].join("\n");
    const path = join(await tempDir(), "wrangler.toml");
    await writeFile(path, toml(ZERO, "1001"));
    await updateWranglerConfig(path, {
      databaseId: DATABASE_ID,
      workerName: "my-app",
    });
    expect(await readFile(path, "utf8")).toBe(
      toml(DATABASE_ID, rateLimitNamespaceId("my-app")),
    );
  });
});

describe("readDatabaseId", () => {
  it.each(['"', "'"])("%s で囲まれた DB の database_id を返す", (q) => {
    const toml = [
      "[[d1_databases]]",
      'binding = "OTHER"',
      `database_id = "${ZERO}"`,
      "[[d1_databases]]",
      'binding = "DB"',
      `database_id=${q}${DATABASE_ID}${q} # comment`,
    ].join("\r\n");
    expect(readDatabaseId(toml)).toBe(DATABASE_ID);
  });

  it("コメント内の代入を値として読まない", () => {
    const toml = `[[d1_databases]]\nbinding = "DB"\ndatabase_id = """${ZERO}""" # database_id = "${DATABASE_ID}"`;
    expect(() => readDatabaseId(toml)).toThrow("database_id");
  });

  it("D1 の設定が無ければ undefined を返す", () => {
    expect(readDatabaseId("")).toBeUndefined();
  });
});

describe("findAccountId", () => {
  it.each([
    ['name = "a"\naccount_id = "x"\n[vars]\n', "x"],
    ['"account_id" = "x"', "x"],
    ["account_id='y' # 本番", "y"],
    ['account_id = ""', undefined],
    ['# account_id = "x"', undefined],
    ['note = """\n[a]\n"""', undefined],
    ['name = "a"\n[vars]\naccount_id = "x"', undefined],
  ])("%j → %s", (toml, expected) => {
    expect(findAccountId(toml)).toBe(expected);
  });

  it.each([
    'account_id = "\\u0030a"',
    'account_id = """x"""',
    "account_id = 1",
    'account_id = "\\u0030a" # example = "other"',
    "note = '''\n[example]\n'''\naccount_id = \"x\"",
    "note = '''\naccount_id = \"y\"\n'''\naccount_id = \"x\"",
  ])("%j は読み取れないエラーにする", (toml) => {
    expect(() => findAccountId(toml)).toThrow("account_id を読み取れません");
  });
});

describe("rateLimitNamespaceId", () => {
  it("Worker 名ごとに決まった、別々の正の整数を返す", () => {
    const names = Array.from({ length: 1000 }, (_, index) => `app-${index}`);
    const ids = names.map(rateLimitNamespaceId);
    expect(ids).toEqual(names.map(rateLimitNamespaceId));
    expect(new Set(ids).size).toBe(names.length);
    for (const id of ids) {
      expect(id).toMatch(/^[1-9]\d*$/);
      expect(Number(id)).toBeLessThanOrEqual(2 ** 31);
    }
  });
});

describe("updateWranglerConfig", () => {
  const options = { databaseId: DATABASE_ID, workerName: "my-app" };
  const toml = `[[d1_databases]]\nbinding = "DB"\ndatabase_id = "${ZERO}"\n`;

  it("ファイルを書き換える。同じ ID なら書き込まない", async () => {
    const path = join(await tempDir(), "wrangler.toml");
    await writeFile(path, toml);
    await updateWranglerConfig(path, options);
    expect(await readFile(path, "utf8")).toBe(toml.replace(ZERO, DATABASE_ID));
    await chmod(path, 0o444);
    await expect(updateWranglerConfig(path, options)).resolves.toBeUndefined();
  });

  it("実際の wrangler.toml のレート制限を Worker 名から決めた値にする", async () => {
    const original = await readFile(
      new URL("../../../server/wrangler.toml", import.meta.url),
      "utf8",
    );
    const path = join(await tempDir(), "wrangler.toml");
    await writeFile(path, original);
    // init 済みの wrangler.toml とも値が重ならない Worker 名にする
    const workerName = "config-file-test";
    await updateWranglerConfig(path, { ...options, workerName });
    const updated = await readFile(path, "utf8");
    expect(updated).toContain(
      `name = "RATE_LIMITER"\nnamespace_id = "${rateLimitNamespaceId(workerName)}"\n`,
    );
    const changed = updated
      .split("\n")
      .filter((line, index) => line !== original.split("\n")[index]);
    expect(changed).toHaveLength(2);
  });

  it("対象が無い、または読めなければエラーにする", async () => {
    const path = join(await tempDir(), "wrangler.toml");
    await expect(readWranglerConfig(path)).rejects.toThrow("読み込めません");
    await writeFile(path, "");
    await expect(updateWranglerConfig(path, options)).rejects.toThrow(
      "d1_databases",
    );
  });
});
