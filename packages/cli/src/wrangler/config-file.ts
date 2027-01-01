import { createHash } from "node:crypto";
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

/**
 * 最初のテーブルより前（ルート）にある `account_id` の値を返す。無いか空なら `undefined`。
 * 別のアカウントと取り違えないよう、確実に読み取れない書き方なら `CliError` を投げる。
 */
export function findAccountId(toml: string): string | undefined {
  const assignment = /^\s*(["']?)account_id\1\s*=(.*)$/m;
  // 複数行の文字列があると、その中の記述をテーブルや設定と区別できない
  const ambiguous = /"""|'''/.test(toml);
  const [root = ""] = ambiguous ? [toml] : toml.split(/^\s*\[/m);
  const assigned = assignment.exec(root)?.[2];
  if (assigned === undefined) {
    return undefined;
  }
  const value = /^\s*(["'])([\w-]*)\1\s*(?:#.*)?$/.exec(assigned)?.[2];
  if (ambiguous || value === undefined) {
    throw new CliError(
      'wrangler.toml の account_id を読み取れません。account_id = "..." の形で 1 行に書いてください。',
    );
  }
  return value || undefined;
}

interface TableEntry {
  /** `[[table]]` の名前。 */
  table: string;
  /** 対象の要素を選ぶための、キーと文字列の値。 */
  match: readonly [key: string, value: string];
  /** 値を置き換えるキー。 */
  key: string;
}

const DATABASE_ID: TableEntry = {
  table: "d1_databases",
  match: ["binding", "DB"],
  key: "database_id",
};

const RATE_LIMIT_NAMESPACE: TableEntry = {
  table: "ratelimits",
  match: ["name", "RATE_LIMITER"],
  key: "namespace_id",
};

/** 1 行の単純な文字列の値。コメント内の代入を拾わないよう、行の最初の `=` に固定する。 */
const STRING_VALUE = /^([^=]*=\s*)(?:"([^"]*)"|'([^']*)')(?=\s*(?:#[^\n]*)?$)/;

/**
 * `[[table]]` のうち `match` に一致する要素の `key` の行番号を返す。
 * 一致する要素が無ければ `undefined` を返し、`key` が無いか、
 * 値が 1 行の単純な文字列でなければ `CliError` を投げる。
 */
function findEntry(
  lines: readonly string[],
  { table, match: [matchKey, matchValue], key }: TableEntry,
): number | undefined {
  // TOML のキーは引用符で囲んでもよい
  const quoted = (name: string) => `["']?${name}["']?`;
  const header = new RegExp(`^\\s*\\[\\[\\s*${quoted(table)}\\s*\\]\\]`);
  const selector = new RegExp(
    `^\\s*${quoted(matchKey)}\\s*=\\s*["']${matchValue}["']`,
  );
  const target = new RegExp(`^\\s*${quoted(key)}\\s*=`);

  let start = -1;
  for (let index = 0; index <= lines.length; index++) {
    const line = lines[index];
    if (line !== undefined && !/^\s*\[/.test(line)) {
      continue;
    }
    if (start >= 0) {
      const block = lines.slice(start, index);
      if (block.some((entry) => selector.test(entry))) {
        const offset = block.findIndex((entry) => target.test(entry));
        if (!STRING_VALUE.test(block[offset] ?? "")) {
          throw new CliError(
            `wrangler.toml の [[${table}]] の ${key} を読み取れません。${key} = "..." の形で 1 行に書いてください。`,
          );
        }
        return start + offset;
      }
    }
    start = header.test(line ?? "") ? index : -1;
  }
  return undefined;
}

/** `entry` の値だけを置き換える。コメントや書式は変えない。無ければ `undefined` を返す。 */
function replaceEntry(
  toml: string,
  entry: TableEntry,
  replacement: string,
): string | undefined {
  const lines = toml.split("\n");
  const index = findEntry(lines, entry);
  if (index === undefined) {
    return undefined;
  }
  lines[index] = (lines[index] ?? "").replace(
    STRING_VALUE,
    `$1"${replacement}"`,
  );
  return lines.join("\n");
}

/** `binding = "DB"` の D1 の `database_id` を読む。D1 の設定が無ければ `undefined` を返す。 */
export function readDatabaseId(toml: string): string | undefined {
  const lines = toml.split("\n");
  const index = findEntry(lines, DATABASE_ID);
  if (index === undefined) {
    return undefined;
  }
  const value = STRING_VALUE.exec(lines[index] ?? "");
  return value?.[2] ?? value?.[3];
}

/** `binding = "DB"` の D1 の `database_id` を置き換える。 */
export function replaceDatabaseId(
  toml: string,
  databaseId: string,
): string | undefined {
  return replaceEntry(toml, DATABASE_ID, databaseId);
}

/**
 * レート制限の `namespace_id` を Worker 名から決める。
 * 同じアカウントで値が重なるとカウンターが共有されるため、Worker ごとに変える。
 * 値は正の整数。同じ Worker 名なら常に同じ値になる。
 */
export function rateLimitNamespaceId(workerName: string): string {
  const hash = createHash("sha256").update(`sheetdb:${workerName}`).digest();
  return String((hash.readUInt32BE(0) >>> 1) + 1);
}

/** デプロイする Worker に合わせて、D1 の ID とレート制限の `namespace_id` を書き込む。 */
export async function updateWranglerConfig(
  path: string,
  { databaseId, workerName }: { databaseId: string; workerName: string },
): Promise<void> {
  const before = await readWranglerConfig(path);
  const withDatabase = replaceDatabaseId(before, databaseId);
  if (withDatabase === undefined) {
    throw new CliError(
      `${path} に binding = "DB" と database_id = "..." を持つ [[d1_databases]] がありません。`,
    );
  }
  // レート制限は任意の機能で、利用者が設定を消していることもあるため、無ければ何もしない
  const after =
    replaceEntry(
      withDatabase,
      RATE_LIMIT_NAMESPACE,
      rateLimitNamespaceId(workerName),
    ) ?? withDatabase;
  if (after === before) {
    return;
  }
  try {
    await writeFile(path, after);
  } catch {
    throw new CliError(`wrangler.toml に書き込めません: ${path}`);
  }
}
