import { ACL_COLUMNS, type ParseAcl } from "@sheetdb/shared";
import { describe, expect, it } from "vitest";
import { ParseError } from "../errors/index.ts";
import { RESERVED_COLUMN_METADATA } from "../schema/index.ts";
import { decodeRow, encodeRow } from "../sheets/values.ts";
import {
  aclToColumns,
  columnsToAcl,
  mergeAclColumns,
  normalizeAcl,
  parseAclSchema,
  splitAclColumns,
  type AclColumns,
} from "./index.ts";

const USER_A = "aaaaaaaaaa";
const USER_B = "bbbbbbbbbb";

const NONE: AclColumns = {
  _public_read: false,
  _public_update: false,
  _public_delete: false,
  _users_read: [],
  _users_update: [],
  _users_delete: [],
  _groups_read: [],
  _groups_update: [],
  _groups_delete: [],
};

/** 設計 §3.1 の例。 */
const EXAMPLE_ACL: ParseAcl = {
  "*": { read: true },
  u7Hk2mQp9a: { read: true, write: true },
  "role:editors": { read: true, write: true },
};
const EXAMPLE_COLUMNS: AclColumns = {
  ...NONE,
  _public_read: true,
  _users_read: ["u7Hk2mQp9a"],
  _users_update: ["u7Hk2mQp9a"],
  _users_delete: ["u7Hk2mQp9a"],
  _groups_read: ["editors"],
  _groups_update: ["editors"],
  _groups_delete: ["editors"],
};

function errorCode(input: unknown): number | undefined {
  try {
    normalizeAcl(input);
  } catch (error) {
    if (error instanceof ParseError) return error.code;
    throw error;
  }
  return undefined;
}

describe("aclToColumns", () => {
  it("設計書の例を変換する", () => {
    expect(aclToColumns(EXAMPLE_ACL)).toEqual(EXAMPLE_COLUMNS);
  });

  it("空の ACL は権限なしにする", () => {
    expect(aclToColumns({})).toEqual(NONE);
  });

  it("* の write を update と delete に展開する", () => {
    expect(aclToColumns({ "*": { write: true } })).toEqual({
      ...NONE,
      _public_update: true,
      _public_delete: true,
    });
  });

  it.each([
    [{ update: true }, true, false],
    [{ delete: true }, false, true],
    [{ write: false, update: true }, true, false],
    [{ write: true, delete: false }, true, false],
    [{ write: true, update: false }, false, true],
    [{ write: false }, false, false],
  ])("%j は update=%s, delete=%s", (entry, update, remove) => {
    expect(aclToColumns({ "*": entry, [USER_A]: entry })).toEqual({
      ...NONE,
      _public_update: update,
      _public_delete: remove,
      _users_update: update ? [USER_A] : [],
      _users_delete: remove ? [USER_A] : [],
    });
  });

  it("キーの順序によらず同じ並びにする", () => {
    const read = { read: true };
    expect(
      aclToColumns({
        "role:b": read,
        [USER_B]: read,
        "role:a": read,
        [USER_A]: read,
      }),
    ).toEqual({
      ...NONE,
      _users_read: [USER_A, USER_B],
      _groups_read: ["a", "b"],
    });
  });
});

describe("columnsToAcl", () => {
  it("設計書の例を復元する", () => {
    expect(columnsToAcl(EXAMPLE_COLUMNS)).toEqual(EXAMPLE_ACL);
  });

  it("欠けたカラムは権限なしとして扱う", () => {
    expect(columnsToAcl({})).toEqual({});
    expect(columnsToAcl({ _public_read: undefined })).toEqual({});
    expect(columnsToAcl({ _users_read: [USER_A] })).toEqual({
      [USER_A]: { read: true },
    });
  });

  it("update と delete の片方だけなら拡張キーを返す", () => {
    expect(
      columnsToAcl({
        _public_update: true,
        _users_delete: [USER_A],
        _groups_read: ["editors"],
        _groups_update: ["editors"],
      }),
    ).toEqual({
      "*": { write: false, update: true, delete: false },
      [USER_A]: { write: false, update: false, delete: true },
      "role:editors": { read: true, write: false, update: true, delete: false },
    });
  });

  it("*、ユーザー、グループの順に、重複なく並べる", () => {
    const acl = columnsToAcl({
      _public_read: true,
      _users_read: [USER_B, USER_A, USER_B],
      _groups_read: ["b", "a", "a"],
    });
    expect(Object.keys(acl)).toEqual(["*", USER_A, USER_B, "role:a", "role:b"]);
  });

  it("objectId でないユーザーを全員やグループへの許可として返さない", () => {
    expect(
      columnsToAcl({ _users_read: ["*", "role:admin", "__proto__", USER_A] }),
    ).toEqual({ [USER_A]: { read: true } });
  });
});

describe("シートに直接書かれたグループ名", () => {
  it("入力で使えない名前でも権限を隠さずに返す", () => {
    expect(columnsToAcl({ _groups_read: ["編集者"] })).toEqual({
      "role:編集者": { read: true },
    });
  });
});

describe("往復変換", () => {
  const flags = [true, false];
  const combinations = flags.flatMap((read) =>
    flags.flatMap((update) =>
      flags.map((remove) => ({ read, update, delete: remove })),
    ),
  );

  it.each(combinations)("%j を保持する", (granted) => {
    const list = (allowed: boolean, value: string) => (allowed ? [value] : []);
    const columns: AclColumns = {
      _public_read: granted.read,
      _public_update: granted.update,
      _public_delete: granted.delete,
      _users_read: list(granted.read, USER_A),
      _users_update: list(granted.update, USER_A),
      _users_delete: list(granted.delete, USER_A),
      _groups_read: list(granted.read, "editors"),
      _groups_update: list(granted.update, "editors"),
      _groups_delete: list(granted.delete, "editors"),
    };
    const acl = columnsToAcl(columns);
    expect(aclToColumns(acl)).toEqual(columns);
    expect(normalizeAcl(acl)).toEqual(acl);
  });

  it("シートのセルを経由しても保持する", () => {
    const cells = encodeRow(
      EXAMPLE_COLUMNS,
      ACL_COLUMNS,
      RESERVED_COLUMN_METADATA,
    );
    const { values } = decodeRow(cells, ACL_COLUMNS, RESERVED_COLUMN_METADATA);
    expect(splitAclColumns(values).acl).toEqual(EXAMPLE_COLUMNS);
  });
});

describe("normalizeAcl", () => {
  it("正規形にし、権限のない主体を除く", () => {
    expect(
      normalizeAcl({
        "role:site admins-1_x": { update: true, delete: true },
        [USER_A]: { read: false, write: false },
        [USER_B]: {},
        "*": { read: true, write: true, delete: false },
      }),
    ).toEqual({
      "*": { read: true, write: false, update: true, delete: false },
      "role:site admins-1_x": { write: true },
    });
    expect(normalizeAcl({})).toEqual({});
  });

  it.each([
    "",
    "**",
    "short",
    "aaaaaaaaaaa",
    "aaaaaaaaa-",
    "role:",
    "role:a/b",
    "Role:editors",
  ])("不正なキー %j は 142", (key) => {
    expect(errorCode({ [key]: { read: true } })).toBe(142);
  });

  it("不正なキーをメッセージで示す", () => {
    expect(() => normalizeAcl({ short: { read: true } })).toThrow(
      'short: ACL key must be "*", an objectId or "role:<name>".',
    );
  });

  it("__proto__ キーも 142", () => {
    const input: unknown = JSON.parse('{"__proto__":{"read":true}}');
    expect(errorCode(input)).toBe(142);
    expect(parseAclSchema.safeParse(input).success).toBe(false);
  });

  it("未知の権限名は 142", () => {
    expect(errorCode({ "*": { read: true, admin: true } })).toBe(142);
  });

  it.each([
    { "*": { read: "true" } },
    { "*": { write: 1 } },
    { "*": { update: null } },
    { "*": true },
    null,
    [],
    "public",
  ])("型の合わない %j は 111", (input) => {
    expect(errorCode(input)).toBe(111);
  });
});

describe("splitAclColumns / mergeAclColumns", () => {
  it("分割した値を元に戻せる", () => {
    const rest = { objectId: USER_A, title: "a", _password_hash: "x" };
    const row = { ...rest, ...EXAMPLE_COLUMNS };
    const split = splitAclColumns(row);
    expect(split).toEqual({ acl: EXAMPLE_COLUMNS, rest });
    expect(mergeAclColumns(split.rest, split.acl)).toEqual(row);
  });

  it("欠けた値や型の合わない値は権限なしにし、配列を正規化する", () => {
    expect(
      splitAclColumns({
        _public_read: "TRUE",
        _public_update: 1,
        _users_read: "*",
        _users_update: [USER_B, 1, null, USER_A, USER_B],
      }).acl,
    ).toEqual({ ...NONE, _users_update: [USER_A, USER_B] });
  });

  it("rest の ACL カラムより acl を優先する", () => {
    expect(mergeAclColumns({ a: 1, _public_read: true }, NONE)).toEqual({
      a: 1,
      ...NONE,
    });
  });
});
