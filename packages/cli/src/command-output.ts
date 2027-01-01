import { stripVTControlCharacters } from "node:util";

const MAX_LINES = 20;

/** 失敗したコマンドの出力のうち、利用者に見せる末尾を返す。`secret` は伏せ字にする。 */
export function outputTail(output: string, secret?: string): string {
  let text = stripVTControlCharacters(output).trim();
  if (secret) {
    text = text.replaceAll(secret, "***");
  }
  return text.split("\n").slice(-MAX_LINES).join("\n");
}
