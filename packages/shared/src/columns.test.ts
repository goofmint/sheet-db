import { describe, expect, expectTypeOf, it } from "vitest";
import {
  ACL_COLUMNS,
  ACL_OPERATIONS,
  ACL_SUBJECTS,
  RESERVED_COLUMNS,
  aclColumn,
  isAclColumn,
  isReservedColumn,
  type AclColumn,
  type AclOperation,
  type AclSubject,
} from "./index.ts";

describe("カラム定数", () => {
  it("ACL カラムは 3 主体 × 3 操作の組み合わせと一致する", () => {
    const combinations = ACL_SUBJECTS.flatMap((subject) =>
      ACL_OPERATIONS.map((operation) => aclColumn(subject, operation)),
    );
    expect(ACL_COLUMNS).toEqual(combinations);
    expectTypeOf<AclColumn>().toEqualTypeOf<`_${AclSubject}_${AclOperation}`>();
  });

  it("予約カラムは設計 §2.1 の 12 列と一致する", () => {
    expect(RESERVED_COLUMNS).toEqual([
      "objectId",
      "createdAt",
      "updatedAt",
      "_public_read",
      "_public_update",
      "_public_delete",
      "_users_read",
      "_users_update",
      "_users_delete",
      "_groups_read",
      "_groups_update",
      "_groups_delete",
    ]);
  });
});

describe("aclColumn", () => {
  it("リテラル型のカラム名を返す", () => {
    const column = aclColumn("users", "update");
    expect(column).toBe("_users_update");
    expectTypeOf(column).toEqualTypeOf<"_users_update">();
  });
});

describe("isAclColumn", () => {
  it.each(ACL_COLUMNS)("%s を ACL カラムと判定する", (name) => {
    expect(isAclColumn(name)).toBe(true);
  });

  it.each(["_public_write", "_password_hash", "objectId", "public_read", ""])(
    "%j を ACL カラムと判定しない",
    (name) => {
      expect(isAclColumn(name)).toBe(false);
    },
  );
});

describe("isReservedColumn", () => {
  it.each([...RESERVED_COLUMNS, "_password_hash"])(
    "%s を予約カラムと判定する",
    (name) => {
      expect(isReservedColumn(name)).toBe(true);
    },
  );

  it.each(["title", "objectid", "username", ""])(
    "%j を予約カラムと判定しない",
    (name) => {
      expect(isReservedColumn(name)).toBe(false);
    },
  );
});
