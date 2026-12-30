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
  logError,
  withLogContext,
} from "../log/index.ts";
import { createSheetsClient, type SheetsClient } from "../sheets/index.ts";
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

  /** 先に受け付けた同じシートの書き込みが、成否によらず終わってから実行する。 */
  async #write(
    sheetName: string,
    run: (client: SheetsClient) => Promise<RowWrite>,
    logContext = currentLogContext(),
  ): Promise<WriteOutcome> {
    // Google スプレッドシートはシート名の大文字小文字を区別しない
    const key = sheetName.toLowerCase();
    const previous = this.#tails.get(key);
    const current = (async () => {
      await previous;
      return withLogContext(logContext, () => this.#execute(sheetName, run));
    })();
    this.#tails.set(key, current);
    try {
      return await current;
    } finally {
      if (this.#tails.get(key) === current) this.#tails.delete(key);
    }
  }

  /** 後続の書き込みを巻き込まないよう、例外を投げない。 */
  async #execute(
    sheetName: string,
    run: (client: SheetsClient) => Promise<RowWrite>,
  ): Promise<WriteOutcome> {
    const { createClient, afterWrite } = dependencies;
    let write: RowWrite;
    try {
      // 設定を読み直すと、変更の前後で別のインスタンスが同じシートに書きうる
      const spreadsheetId = this.ctx.id.name;
      if (spreadsheetId === undefined) {
        throw new ConfigError("SheetWriter は名前を指定して呼び出してください");
      }
      write = await run(await createClient(this.env, spreadsheetId));
    } catch (error) {
      const { code, message } = toParseError(error);
      if (code === PARSE_ERROR_CODES.InternalServerError) {
        logInternalError(error, { sheetName });
      }
      return { ok: false, error: { code, error: message } };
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
