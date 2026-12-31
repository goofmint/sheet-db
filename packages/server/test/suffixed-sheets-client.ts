import { quoteSheetName, type SheetsClient } from "../src/sheets/index.ts";

/**
 * すべてのシート名の末尾に `suffix` を付けて読み書きするクライアント。
 * `_Users` のように名前が決まっているシートの処理を、実行ごとに別のシートで試すために使う。
 * シートの一覧には `suffix` の付いたシートだけを、`suffix` を除いた名前で含める。
 */
export function suffixedSheetsClient(
  client: SheetsClient,
  suffix: string,
): SheetsClient {
  const range = (value: string) => {
    const at = value.lastIndexOf("!");
    const name = value
      .slice(0, at)
      .replace(/^'(.*)'$/, "$1")
      .replaceAll("''", "'");
    if (at < 0) throw new Error("シート名の無い範囲には対応していません");
    return quoteSheetName(name + suffix) + value.slice(at);
  };
  return {
    getValues: (r) => client.getValues(range(r)),
    batchGetValues: (ranges) => client.batchGetValues(ranges.map(range)),
    getSheetValues: (name, options) =>
      client.getSheetValues(name + suffix, options),
    updateValues: (r, values) => client.updateValues(range(r), values),
    batchUpdateValues: (data) =>
      client.batchUpdateValues(
        data.map(({ range: r, values }) => ({ range: range(r), values })),
      ),
    clearValues: (r) => client.clearValues(range(r)),
    async getSpreadsheetMeta() {
      const { sheets, ...meta } = await client.getSpreadsheetMeta();
      return {
        ...meta,
        sheets: sheets
          .filter(({ title }) => title.endsWith(suffix))
          .map((sheet) => ({
            ...sheet,
            title: sheet.title.slice(0, -suffix.length),
          })),
      };
    },
    addSheet: (title, size) => client.addSheet(title + suffix, size),
    appendColumns: (name, count) => client.appendColumns(name + suffix, count),
    ensureGridSize: (name, size) => client.ensureGridSize(name + suffix, size),
  };
}
