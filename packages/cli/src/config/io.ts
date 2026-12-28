import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { CliError } from "../errors.ts";
import { configSchema, validate, type SheetDbConfig } from "./schema.ts";

export const DEFAULT_CONFIG_FILE = "sheetdb.config.json";

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error
    ? String(error.code)
    : "UNKNOWN";
}

/** 設定ファイルを読み込む。ファイルが無ければ `undefined` を返す。 */
export async function readConfig(
  path: string,
): Promise<SheetDbConfig | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw new CliError(
      `設定ファイルを読み込めません（${errorCode(error)}）: ${path}`,
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // JSON.parse のメッセージはファイルの内容を含むため、表示しない
    throw new CliError(`設定ファイルが JSON として不正です: ${path}`);
  }
  const result = validate(configSchema, json);
  if (!result.ok) {
    throw new CliError(
      `設定ファイルの内容が不正です: ${path}\n${result.message}`,
    );
  }
  return result.value;
}

/**
 * 設定を検証して保存する。書き込みに失敗しても、既存のファイルは元のまま残る。
 * `overwrite` が false のとき、ファイルが既にあればエラーにする。
 */
export async function writeConfig(
  path: string,
  config: unknown,
  { overwrite }: { overwrite: boolean },
): Promise<void> {
  const result = validate(configSchema, config);
  if (!result.ok) {
    throw new CliError(`保存する設定が不正です。\n${result.message}`);
  }

  const temporary = `${path}.${randomUUID()}.tmp`;
  let reserved = false;
  try {
    if (!overwrite) {
      // 排他的に作成して、確認後に作られたファイルを上書きしないようにする
      const handle = await open(path, "wx");
      reserved = true;
      await handle.close();
    }
    await writeFile(temporary, `${JSON.stringify(result.value, null, 2)}\n`, {
      flag: "wx",
    });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    if (reserved) {
      await rm(path, { force: true });
    }
    throw new CliError(
      errorCode(error) === "EEXIST"
        ? `設定ファイルが既に存在します: ${path}`
        : `設定ファイルを保存できません（${errorCode(error)}）: ${path}`,
    );
  }
}
