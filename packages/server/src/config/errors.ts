/**
 * 設定・Secret の読み書きに失敗したことを表す。
 * メッセージに含めてよいのはキー名だけで、値・暗号文・鍵は含めない。
 */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}
