/**
 * 利用者にそのまま表示してよいエラー。
 * メッセージはターミナルや CI のログに残るため、秘匿情報を含めない。
 */
export class CliError extends Error {
  override readonly name: string = "CliError";
  readonly exitCode: number = 1;
}

/** 利用者が Ctrl+C などで中断した。 */
export class CancelledError extends CliError {
  override readonly name = "CancelledError";
  override readonly exitCode = 130;

  constructor(message = "中断しました。") {
    super(message);
  }
}
