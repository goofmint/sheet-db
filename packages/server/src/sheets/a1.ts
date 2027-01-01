import { z } from "zod";

/**
 * A1 表記の組み立て。列番号は 0 始まり、行番号はシートの表示どおり 1 始まりとする。
 */

const lettersSchema = z.string().regex(/^[A-Za-z]+$/);

/** `min` 以上の整数でなければ RangeError。 */
export function assertInteger(value: number, min: number, label: string): void {
  if (!z.int().min(min).safeParse(value).success) {
    throw new RangeError(`${label}は ${min} 以上の整数で指定してください`);
  }
}

/** 0 → `A`、25 → `Z`、26 → `AA`。 */
export function columnIndexToLetter(index: number): string {
  assertInteger(index, 0, "列番号");
  let letters = "";
  for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  }
  return letters;
}

/** `A` → 0、`Z` → 25、`AA` → 26。小文字も受け付ける。 */
export function letterToColumnIndex(letters: string): number {
  if (!lettersSchema.safeParse(letters).success) {
    throw new RangeError("列名は英字で指定してください");
  }
  let index = 0;
  for (const letter of letters.toUpperCase()) {
    index = index * 26 + letter.charCodeAt(0) - 64;
  }
  return index - 1;
}

/** シート名を `'` で囲む。名前の中の `'` は二重にする。 */
export function quoteSheetName(sheetName: string): string {
  return `'${sheetName.replaceAll("'", "''")}'`;
}

/** A1 表記の範囲からシート名を取り出す。囲みと二重の `'` は元に戻す。シート名が無ければ undefined。 */
export function sheetNameOfRange(range: string): string | undefined {
  const quoted = /^'((?:[^']|'')*)'(?:!|$)/.exec(range)?.[1];
  if (quoted !== undefined) return quoted.replaceAll("''", "'");
  return /^([^'!]+)!/.exec(range)?.[1];
}

/** 数字を含む名前はセル番地（`A1`、`R1C1`）と紛れうるため、英字と `_` だけの名前以外は囲む。 */
function sheetPrefix(sheetName: string): string {
  return /^[A-Za-z_]+$/.test(sheetName) ? sheetName : quoteSheetName(sheetName);
}

function cell(columnIndex: number, rowNumber: number): string {
  assertInteger(rowNumber, 1, "行番号");
  return `${columnIndexToLetter(columnIndex)}${rowNumber}`;
}

/** 1 セルの参照。例: `cellRef("_Users", 0, 3)` → `_Users!A3` */
export function cellRef(
  sheetName: string,
  columnIndex: number,
  rowNumber: number,
): string {
  return `${sheetPrefix(sheetName)}!${cell(columnIndex, rowNumber)}`;
}

/** 両端を含む範囲の参照。例: `rangeRef("_Users", 0, 3, 2, 3)` → `_Users!A3:C3` */
export function rangeRef(
  sheetName: string,
  startColumn: number,
  startRow: number,
  endColumn: number,
  endRow: number,
): string {
  return `${cellRef(sheetName, startColumn, startRow)}:${cell(endColumn, endRow)}`;
}
