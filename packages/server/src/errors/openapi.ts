import { z } from "@hono/zod-openapi";
import {
  PARSE_ERROR_CODES,
  PARSE_ERROR_MESSAGES,
  type ParseErrorCode,
} from "@sheetdb/shared";

/** エラーレスポンスの本文（設計 §4.1）。 */
export const ParseErrorSchema = z
  .object({
    code: z.literal(Object.values(PARSE_ERROR_CODES)).openapi({
      // zod-openapi は複数値の literal の先頭しか出力しないため、明示する
      enum: Object.values(PARSE_ERROR_CODES),
      description: "Parse 互換のエラーコード",
      example: PARSE_ERROR_CODES.ObjectNotFound,
    }),
    error: z.string().openapi({
      example: PARSE_ERROR_MESSAGES[PARSE_ERROR_CODES.ObjectNotFound],
    }),
  })
  .openapi("ParseError");

/**
 * `createRoute()` の `responses` に書くエラーレスポンス定義を作る。
 * 同じ HTTP ステータスで返るコードはまとめて渡す。
 *
 * @example
 * responses: { 400: errorResponse(102, 111), 404: errorResponse(101) }
 */
export function errorResponse(...codes: [ParseErrorCode, ...ParseErrorCode[]]) {
  return {
    description: codes
      .map((code) => `${code}: ${PARSE_ERROR_MESSAGES[code]}`)
      .join(" / "),
    content: { "application/json": { schema: ParseErrorSchema } },
  };
}
