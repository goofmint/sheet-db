import { DurableObject } from "cloudflare:workers";
import { PARSE_ERROR_CODES, type ParseErrorBody } from "@sheetdb/shared";
import { applyWriteToCache } from "../cache/index.ts";
import { ConfigError } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import type { Bindings } from "../env.ts";
import { logInternalError, toParseError } from "../errors/index.ts";
import { getGoogleTokenProviderFromEnv } from "../google/index.ts";
import {
  currentLogContext,
  type LogContext,
  type LogFields,
  logError,
  withStoredLogs,
} from "../log/index.ts";
import {
  cellRef,
  createSheetsClient,
  DEFAULT_SHEET_NAMES,
  ensureDefaultSheets,
  readHeader,
  SheetsApiError,
  type SheetsApiErrorReason,
  type SheetsClient,
} from "../sheets/index.ts";
import {
  clearRow,
  type CreateOptions,
  insertRow,
  type RowWrite,
  updateRow,
  type UpdateOptions,
} from "./rows.ts";

/** RPC は例外の型とコードを保てないため、失敗も値で返す。 */
export type WriteOutcome =
  { ok: true; write: RowWrite } | { ok: false; error: ParseErrorBody };

/** `reason` は Sheets API が原因の失敗で、選び直しで解決するかの判定に使う。 */
export type PrepareOutcome =
  | { ok: true }
  | { ok: false; error: ParseErrorBody; reason?: SheetsApiErrorReason };

export interface SheetWriterDependencies {
  /** 書き込みごとに呼ぶ。`spreadsheetId` は、呼ばれた Durable Object の名前。 */
  createClient: (env: Bindings, spreadsheetId: string) => Promise<SheetsClient>;
  /**
   * シートへの書き込みが成功した後、同じシートの次の書き込みより前に呼ぶ。
   * 既定では、書いた行をキャッシュに反映する。
   */
  afterWrite: (env: Bindings, write: RowWrite) => Promise<void>;
}

const defaults: SheetWriterDependencies = {
  createClient: async (env, spreadsheetId) =>
    createSheetsClient({
      spreadsheetId,
      tokenProvider: await getGoogleTokenProviderFromEnv(createDb(env.DB), env),
    }),
  async afterWrite(env, write) {
    await applyWriteToCache(createDb(env.DB), write);
  },
};
let dependencies = defaults;

/**
 * 依存を差し替える。省略した項目は既定に戻る。テスト専用。
 * Durable Object のコンストラクターには引数を渡せないため、モジュール変数を介す。
 */
export function setSheetWriterDependencies(
  overrides: Partial<SheetWriterDependencies> = {},
): void {
  dependencies = { ...defaults, ...overrides };
}

/**
 * 何も書かずに準備が済んだスプレッドシートに、書き込めることを確かめる。
 * 見出しのセルに同じ値を書くため、見える内容は変わらない（数式で入力した見出しは文字列になる）。
 * Drive API の `canEdit` は、保存先が S3 なら API を有効にしていないため使わない。
 */
async function assertWritable(client: SheetsClient): Promise<void> {
  const { columns } = await readHeader(client, "_Users");
  await client.updateValues(cellRef("_Users", columns.indexOf("objectId"), 1), [
    ["objectId"],
  ]);
}

/** 内部エラーの詳細はログにだけ残し、呼び出し元には渡さない。 */
function toErrorBody(error: unknown, fields?: LogFields): ParseErrorBody {
  const { code, message } = toParseError(error);
  if (code === PARSE_ERROR_CODES.InternalServerError) {
    logInternalError(error, fields);
  }
  return { code, error: message };
}

/**
 * スプレッドシートへの行の書き込みを、シートごとに直列化する（設計 §5.3）。
 * ACL は評価しない。呼び出しには `getSheetWriter()` を使う。
 * 末尾の `logContext` は、呼び出し元の要求とログを対応させるために渡す。
 */
export class SheetWriter extends DurableObject<Bindings> {
  /** シートごとの、最後に受け付けた書き込みの完了。 */
  readonly #tails = new Map<string, Promise<unknown>>();

  createRow(
    sheetName: string,
    values: Record<string, unknown>,
    options: CreateOptions,
    logContext?: LogContext,
  ): Promise<WriteOutcome> {
    return this.#write(
      sheetName,
      (client) => insertRow(client, sheetName, values, options),
      logContext,
    );
  }

  updateRow(
    sheetName: string,
    objectId: string,
    changes: Record<string, unknown>,
    options: UpdateOptions,
    logContext?: LogContext,
  ): Promise<WriteOutcome> {
    return this.#write(
      sheetName,
      (client) => updateRow(client, sheetName, objectId, changes, options),
      logContext,
    );
  }

  deleteRow(
    sheetName: string,
    objectId: string,
    logContext?: LogContext,
  ): Promise<WriteOutcome> {
    return this.#write(
      sheetName,
      (client) => clearRow(client, sheetName, objectId),
      logContext,
    );
  }

  /**
   * 既定シートを用意する（`ensureDefaultSheets`）。カラムの追加位置が競合しないよう、
   * 既定シートへの書き込みや、同時に呼ばれた自分自身とも直列化する。
   */
  prepareDefaultSheets(logContext?: LogContext): Promise<PrepareOutcome> {
    return this.#enqueue(
      DEFAULT_SHEET_NAMES,
      async () => {
        try {
          const client = await this.#createClient();
          const reports = await ensureDefaultSheets(client);
          if (reports.every(({ addedColumns }) => addedColumns.length === 0)) {
            await assertWritable(client);
          }
          return { ok: true };
        } catch (error) {
          return {
            ok: false,
            error: toErrorBody(error),
            ...(error instanceof SheetsApiError && { reason: error.reason }),
          };
        }
      },
      logContext,
    );
  }

  #write(
    sheetName: string,
    run: (client: SheetsClient) => Promise<RowWrite>,
    logContext?: LogContext,
  ): Promise<WriteOutcome> {
    return this.#enqueue(
      [sheetName],
      () => this.#execute(sheetName, run),
      logContext,
    );
  }

  /**
   * 先に受け付けた同じシートの処理が、すべて終わってから実行する。
   * 後続の処理を巻き込まないよう、`task` は例外を投げないこと。
   */
  async #enqueue<T>(
    sheetNames: readonly string[],
    task: () => Promise<T>,
    logContext = currentLogContext(),
  ): Promise<T> {
    // Google スプレッドシートはシート名の大文字小文字を区別しない
    const keys = sheetNames.map((name) => name.toLowerCase());
    const previous = keys.flatMap((key) => this.#tails.get(key) ?? []);
    const current = (async () => {
      await Promise.all(previous);
      const waitUntil = (promise: Promise<unknown>) => {
        this.ctx.waitUntil(promise);
      };
      return withStoredLogs(logContext, { d1: this.env.DB, waitUntil }, task);
    })();
    for (const key of keys) this.#tails.set(key, current);
    try {
      return await current;
    } finally {
      for (const key of keys) {
        if (this.#tails.get(key) === current) this.#tails.delete(key);
      }
    }
  }

  #createClient(): Promise<SheetsClient> {
    // 設定を読み直すと、変更の前後で別のインスタンスが同じシートに書きうる
    const spreadsheetId = this.ctx.id.name;
    if (spreadsheetId === undefined) {
      throw new ConfigError("SheetWriter は名前を指定して呼び出してください");
    }
    return dependencies.createClient(this.env, spreadsheetId);
  }

  /** 後続の書き込みを巻き込まないよう、例外を投げない。 */
  async #execute(
    sheetName: string,
    run: (client: SheetsClient) => Promise<RowWrite>,
  ): Promise<WriteOutcome> {
    const { afterWrite } = dependencies;
    let write: RowWrite;
    try {
      write = await run(await this.#createClient());
    } catch (error) {
      return { ok: false, error: toErrorBody(error, { sheetName }) };
    }
    try {
      await afterWrite(this.env, write);
    } catch (error) {
      // シートには反映済みなので、失敗と応答して再送させると二重に書き込まれる
      logError("cache_write_failed", error, { sheetName });
    }
    return { ok: true, write };
  }
}
