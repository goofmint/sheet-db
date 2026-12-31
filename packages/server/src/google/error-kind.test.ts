import { describe, expect, it } from "vitest";
import { SheetsApiError } from "../sheets/errors.ts";
import { StorageError } from "../storage/errors.ts";
import {
  errorKindOf,
  googleReasonSchema,
  httpErrorKind,
} from "./error-kind.ts";
import { GoogleAuthError } from "./errors.ts";

describe("httpErrorKind", () => {
  it.each([
    [400, undefined, "invalid_request"],
    [401, undefined, "auth"],
    [403, "PERMISSION_DENIED", "auth"],
    [403, "rateLimitExceeded", "quota"],
    [403, "userRateLimitExceeded", "quota"],
    [403, "quotaExceeded", "quota"],
    [404, undefined, "not_found"],
    [409, undefined, "invalid_request"],
    [429, undefined, "quota"],
    [500, undefined, "unavailable"],
    [503, "rateLimitExceeded", "unavailable"],
    [302, undefined, "invalid_request"],
    [200, undefined, "unknown"],
  ])("%i（%s）は %s", (status, reason, kind) => {
    expect(httpErrorKind(status, reason)).toBe(kind);
  });
});

describe("errorKindOf", () => {
  it.each([
    [new SheetsApiError("permission_denied", 403), "auth"],
    [new SheetsApiError("rate_limited", 403, "quotaExceeded"), "quota"],
    [new SheetsApiError("not_found"), "not_found"],
    [new SheetsApiError("network_error"), "network"],
    [new SheetsApiError("invalid_response"), "unknown"],
    [
      new GoogleAuthError("refresh_token_revoked", "invalid_grant", 400),
      "auth",
    ],
    [new GoogleAuthError("token_request_rejected", undefined, 400), "auth"],
    [new GoogleAuthError("token_endpoint_unavailable"), "network"],
    [
      new GoogleAuthError("token_endpoint_unavailable", undefined, 429),
      "quota",
    ],
    [new GoogleAuthError("invalid_token_response"), "unknown"],
    [
      new StorageError("unavailable", undefined, 403, "rateLimitExceeded"),
      "quota",
    ],
    [new StorageError("request_rejected", "google_refresh_token"), "auth"],
    [new StorageError("unavailable"), "unavailable"],
    [new StorageError("network_error"), "network"],
    [new StorageError("not_configured", "s3_bucket"), undefined],
    [new Error("dummy"), undefined],
    ["dummy", undefined],
  ])("%o は %s", (error, kind) => {
    expect(errorKindOf(error)).toBe(kind);
  });
});

it("エラーコードの形をしていない文字列は通さない", () => {
  expect(googleReasonSchema.parse("rateLimitExceeded")).toBe(
    "rateLimitExceeded",
  );
  expect(googleReasonSchema.parse("Bearer abc.123")).toBeUndefined();
});
