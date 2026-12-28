import { PARSE_ERROR_CODES } from "@sheetdb/shared";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { MetadataError, type ValidationIssue } from "../schema/index.ts";
import { ValueCodecError } from "../sheets/values.ts";
import {
  internalServerError,
  objectNotFound,
  operationForbidden,
  validationError,
} from "./factories.ts";
import { ParseError } from "./parse-error.ts";

/**
 * `validateObject()` の検証エラーを 1 つの `ParseError` にまとめる。
 * コードは先頭のエラーのものを使い、メッセージはすべて連結する。
 */
export function fromValidationIssues(
  issues: readonly Pick<ValidationIssue, "code" | "message">[],
): ParseError {
  const [first] = issues;
  if (first === undefined) return validationError();
  return new ParseError(
    first.code,
    issues.map(({ message }) => message).join(" "),
  );
}

/** Zod の検証エラーを変換する。型の不一致は 111、それ以外は 142 とする。 */
export function fromZodError(error: z.core.$ZodError): ParseError {
  return fromValidationIssues(
    error.issues.map(({ code, path, message }) => ({
      code:
        code === "invalid_type"
          ? PARSE_ERROR_CODES.IncorrectType
          : PARSE_ERROR_CODES.ValidationError,
      message: `${path.length > 0 ? `${path.join(".")}: ` : ""}${message.replace(/\.?$/, ".")}`,
    })),
  );
}

/** Hono 自身が投げる例外。メッセージに内部情報が入りうるため、固定の文言にする。 */
function fromHttpException({ status }: HTTPException): ParseError {
  if (status < 400 || status >= 500) return internalServerError();
  const clientStatus = status as ParseError["status"];
  switch (status) {
    case 401:
    case 403:
      return operationForbidden(undefined, clientStatus);
    case 404:
      return objectNotFound();
    default:
      return validationError("Malformed request.", clientStatus);
  }
}

/**
 * 任意の例外を `ParseError` に変換する。
 * ここに挙げていない例外（`ConfigError`、`GoogleAuthError` など）は、
 * 内容を公開せず内部エラーにする。
 */
export function toParseError(error: unknown): ParseError {
  if (error instanceof ParseError) {
    return error.code === PARSE_ERROR_CODES.InternalServerError
      ? internalServerError()
      : error;
  }
  if (error instanceof z.core.$ZodError) return fromZodError(error);
  if (error instanceof MetadataError || error instanceof ValueCodecError) {
    return new ParseError(error.code, error.message);
  }
  if (error instanceof HTTPException) return fromHttpException(error);
  return internalServerError();
}
