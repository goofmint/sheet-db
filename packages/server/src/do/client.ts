import { ConfigError, getConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import type { Bindings } from "../env.ts";
import { ParseError } from "../errors/index.ts";
import { currentLogContext, type LogContext } from "../log/index.ts";
import type { CreateOptions, RowWrite, UpdateOptions } from "./rows.ts";
import type { PrepareOutcome, WriteOutcome } from "./sheet-writer.ts";

type Values = Readonly<Record<string, unknown>>;

/** 失敗時は ParseError。原因が内部エラーなら、詳細は Durable Object のログにだけ残る。 */
export interface SheetWriterClient {
  /**
   * オブジェクトを作成する。メタデータの検証、既定値、`objectId`、日時の付与を含む。
   * `values` には ACL カラムを含められる。クライアントが送った予約キーは事前に除くこと。
   * シートが無ければ `allowCreateSheet` に従って作成し、許可されていなければ 141。
   */
  createRow(
    sheetName: string,
    values: Values,
    options: CreateOptions,
  ): Promise<RowWrite>;
  /** `changes` の値には原子操作（`{"__op": ...}`）も指定できる。行が無ければ 101。 */
  updateRow(
    sheetName: string,
    objectId: string,
    changes: Values,
    options: UpdateOptions,
  ): Promise<RowWrite>;
  /** 行を空欄にする。行が無ければ 101。 */
  deleteRow(sheetName: string, objectId: string): Promise<RowWrite>;
}

/** RPC の型変換は `unknown` を含む値を扱えないため、実際に渡る形をここで宣言する。 */
interface SheetWriterRpc {
  createRow(
    ...args: [...Parameters<SheetWriterClient["createRow"]>, LogContext]
  ): Promise<WriteOutcome>;
  updateRow(
    ...args: [...Parameters<SheetWriterClient["updateRow"]>, LogContext]
  ): Promise<WriteOutcome>;
  deleteRow(
    ...args: [...Parameters<SheetWriterClient["deleteRow"]>, LogContext]
  ): Promise<WriteOutcome>;
}

/** 指定したスプレッドシートに既定シートを用意する。失敗も値で返す。 */
export async function prepareDefaultSheets(
  env: Bindings,
  spreadsheetId: string,
): Promise<PrepareOutcome> {
  const stub = env.SHEET_WRITER.getByName(spreadsheetId) as unknown as {
    prepareDefaultSheets(logContext: LogContext): Promise<PrepareOutcome>;
  };
  return stub.prepareDefaultSheets(currentLogContext());
}

/** 設定中のスプレッドシートを担当する `SheetWriter` を呼び出すクライアントを返す。 */
export async function getSheetWriter(
  env: Bindings,
): Promise<SheetWriterClient> {
  const spreadsheetId = await getConfig(
    createDb(env.DB),
    env,
    "spreadsheet_id",
  );
  if (spreadsheetId === undefined) {
    throw new ConfigError("設定 spreadsheet_id が設定されていません");
  }
  const stub = env.SHEET_WRITER.getByName(
    spreadsheetId,
  ) as unknown as SheetWriterRpc;
  return {
    createRow: async (...args) =>
      unwrap(await stub.createRow(...args, currentLogContext())),
    updateRow: async (...args) =>
      unwrap(await stub.updateRow(...args, currentLogContext())),
    deleteRow: async (...args) =>
      unwrap(await stub.deleteRow(...args, currentLogContext())),
  };
}

function unwrap(outcome: WriteOutcome): RowWrite {
  if (outcome.ok) return outcome.write;
  throw new ParseError(outcome.error.code, outcome.error.error);
}
