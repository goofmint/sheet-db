import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DATABASE_ID } from "../../test/fake-wrangler.ts";
import { tempDir } from "../../test/temp-dir.ts";
import {
  hasAccountId,
  readWranglerConfig,
  replaceDatabaseId,
  writeDatabaseId,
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
    [
      "値が三重引用符",
      `[[d1_databases]]\nbinding = "DB"\ndatabase_id = """${ZERO}"""`,
    ],
    ["database_id が無い", '[[d1_databases]]\nbinding = "DB"'],
  ])("%s なら undefined", (_, toml) => {
    expect(replaceDatabaseId(toml, DATABASE_ID)).toBeUndefined();
  });
});

describe("hasAccountId", () => {
  it.each([
    ['name = "a"\naccount_id = "x"\n[vars]\n', true],
    ['"account_id" = "x"', true],
    ['# account_id = "x"', false],
    ['name = "a"\n[vars]\naccount_id = "x"', false],
  ])("%j → %s", (toml, expected) => {
    expect(hasAccountId(toml)).toBe(expected);
  });
});

describe("writeDatabaseId", () => {
  const toml = `[[d1_databases]]\nbinding = "DB"\ndatabase_id = "${ZERO}"\n`;

  it("ファイルを書き換える。同じ ID なら書き込まない", async () => {
    const path = join(await tempDir(), "wrangler.toml");
    await writeFile(path, toml);
    await writeDatabaseId(path, DATABASE_ID);
    expect(await readFile(path, "utf8")).toBe(toml.replace(ZERO, DATABASE_ID));
    await chmod(path, 0o444);
    await expect(writeDatabaseId(path, DATABASE_ID)).resolves.toBeUndefined();
  });

  it("対象が無い、または読めなければエラーにする", async () => {
    const path = join(await tempDir(), "wrangler.toml");
    await expect(readWranglerConfig(path)).rejects.toThrow("読み込めません");
    await writeFile(path, "");
    await expect(writeDatabaseId(path, DATABASE_ID)).rejects.toThrow(
      "d1_databases",
    );
  });
});
