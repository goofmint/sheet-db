import { PARSE_ERROR_CODES } from "@sheetdb/shared";

/** カラムメタデータ（2 行目）の定義自体が不正なことを表す。 */
export class MetadataError extends Error {
  override readonly name = "MetadataError";
  readonly code = PARSE_ERROR_CODES.ValidationError;

  /** `column` はセル単体の解析時には分からないため、シート単位の解析で付与する。 */
  constructor(
    readonly reason: string,
    readonly column?: string,
  ) {
    super(
      column === undefined
        ? `Invalid column metadata: ${reason}`
        : `Invalid metadata for column "${column}": ${reason}`,
    );
  }
}
