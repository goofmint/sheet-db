import { describe, expect, it } from "vitest";
import { isReservedName } from "./index.ts";

describe("isReservedName", () => {
  it.each(["_Users", "_public_read", "_"])("%s を予約名と判定する", (name) => {
    expect(isReservedName(name)).toBe(true);
  });

  it.each(["Posts", "user_id", ""])("%j を予約名と判定しない", (name) => {
    expect(isReservedName(name)).toBe(false);
  });
});
