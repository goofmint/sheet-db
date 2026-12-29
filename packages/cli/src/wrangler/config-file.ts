import { readFile, writeFile } from "node:fs/promises";
import { CliError } from "../errors.ts";

/** `wrangler.toml` を読む。 */
export async function readWranglerConfig(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new CliError(`wrangler.toml を読み込めません: ${path}`);
  }
}

/** 最初のテーブルより前（ルート）に `account_id` があるかを返す。 */
export function hasAccountId(toml: string): boolean {
  const [root = ""] = toml.split(/^\s*\[/m);
  return /^\s*(["']?)account_id\1\s*=/m.test(root);
}

/**
 * `binding = "DB"` の `[[d1_databases]]` にある `database_id` の値だけを置き換える。
 * コメントや書式は変えない。対象が無いか、値が 1 行の単純な文字列でなければ `undefined` を返す。
 */
export function replaceDatabaseId(
  toml: string,
  databaseId: string,
): string | undefined {
  const lines = toml.split("\n");
  let start = -1;
  for (let index = 0; index <= lines.length; index++) {
    const line = lines[index];
    if (line !== undefined && !/^\s*\[/.test(line)) {
      continue;
    }
    if (start >= 0) {
      const block = lines.slice(start, index);
      const target = block.findIndex((entry) =>
        /^\s*database_id\s*=/.test(entry),
      );
      if (
        target >= 0 &&
        block.some((entry) => /^\s*binding\s*=\s*["']DB["']/.test(entry))
      ) {
        const value = /=\s*(?:"[^"]*"|'[^']*')(?=\s*(?:#[^\n]*)?$)/;
        const line = block[target] ?? "";
        if (!value.test(line)) {
          return undefined;
        }
        lines[start + target] = line.replace(value, `= "${databaseId}"`);
        return lines.join("\n");
      }
    }
    start = /^\s*\[\[\s*d1_databases\s*\]\]/.test(line ?? "") ? index : -1;
  }
  return undefined;
}

/** `wrangler.toml` に D1 の ID を書き込む。 */
export async function writeDatabaseId(
  path: string,
  databaseId: string,
): Promise<void> {
  const before = await readWranglerConfig(path);
  const after = replaceDatabaseId(before, databaseId);
  if (after === undefined) {
    throw new CliError(
      `${path} に binding = "DB" と database_id = "..." を持つ [[d1_databases]] がありません。`,
    );
  }
  if (after === before) {
    return;
  }
  try {
    await writeFile(path, after);
  } catch {
    throw new CliError(`wrangler.toml に書き込めません: ${path}`);
  }
}
