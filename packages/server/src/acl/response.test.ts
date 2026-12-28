import { describe, expect, it } from "vitest";
import {
  fromCacheRow,
  fromSheetRow,
  toParseObject,
  userToParseObject,
  type CacheRowValues,
} from "./index.ts";

const USER = "aaaaaaaaaa";
const BASE = {
  objectId: "obj0000001",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
};
const PUBLIC_READ = { "*": { read: true } };

const CACHE_ROW: CacheRowValues = {
  ...BASE,
  data: { title: "hello" },
  publicRead: true,
  publicUpdate: false,
  publicDelete: false,
  usersRead: [USER],
  usersUpdate: [USER],
  usersDelete: [USER],
  groupsRead: [],
  groupsUpdate: ["editors"],
  groupsDelete: [],
};

describe("toParseObject", () => {
  it("`_` 始まりのカラムを除き、ACL を付ける", () => {
    const values = {
      ...BASE,
      title: "hello",
      _public_read: true,
      _password_hash: "dummy",
      _unknown: 1,
    };
    const before = structuredClone(values);
    expect(toParseObject(values)).toEqual({
      ...BASE,
      title: "hello",
      ACL: PUBLIC_READ,
    });
    expect(values).toEqual(before);
  });

  it("値の中の `_` 始まりのキーは残す", () => {
    const author = { __type: "Pointer", className: "_User", objectId: USER };
    expect(toParseObject({ author })).toEqual({ author });
  });

  it("update と delete の片方だけなら拡張キーを返す", () => {
    expect(toParseObject({ _groups_update: ["editors"] })).toEqual({
      ACL: { "role:editors": { write: false, update: true, delete: false } },
    });
  });

  it("ACL カラムがあって権限が無ければ空の ACL を返す", () => {
    expect(toParseObject({ _public_read: false })).toEqual({ ACL: {} });
  });

  it("ACL カラムが無ければ ACL を返さず、同名のカラムも返さない", () => {
    expect(toParseObject({ ...BASE, ACL: PUBLIC_READ })).toEqual(BASE);
  });

  it("includeAcl が false なら ACL を返さない", () => {
    expect(
      toParseObject({ ...BASE, _public_read: true }, { includeAcl: false }),
    ).toEqual(BASE);
  });

  describe("keys / excludeKeys", () => {
    const values = {
      ...BASE,
      title: "hello",
      body: "text",
      _public_read: true,
      _password_hash: "dummy",
    };
    const always = { ...BASE, ACL: PUBLIC_READ };

    it.each([
      ["指定したフィールドだけを返す", ["title"], { title: "hello" }],
      ["ドット区切りは最上位を返す", ["title.x"], { title: "hello" }],
      [
        "`_` 始まりは指定しても返さない",
        ["_password_hash", "_public_read"],
        {},
      ],
      ["空配列なら常に返すフィールドだけ", [], {}],
    ])("keys: %s", (_, keys, expected) => {
      expect(toParseObject(values, { keys })).toEqual({
        ...always,
        ...expected,
      });
    });

    it("excludeKeys は指定したフィールドを除き、常に返すフィールドは残す", () => {
      const excludeKeys = ["body", "objectId", "createdAt", "updatedAt", "ACL"];
      expect(toParseObject(values, { excludeKeys })).toEqual({
        ...always,
        title: "hello",
      });
    });

    it("ドット区切りの excludeKeys では最上位を除かない", () => {
      expect(toParseObject(values, { excludeKeys: ["title.x"] })).toEqual(
        toParseObject(values),
      );
    });

    it("両方にあれば excludeKeys を優先する", () => {
      expect(
        toParseObject(values, {
          keys: ["title", "body"],
          excludeKeys: ["body"],
        }),
      ).toEqual({ ...always, title: "hello" });
    });
  });
});

describe("fromCacheRow", () => {
  it("専用列を ACL カラムに戻し、応答に変換できる", () => {
    expect(toParseObject(fromCacheRow(CACHE_ROW))).toEqual({
      ...BASE,
      title: "hello",
      ACL: {
        "*": { read: true },
        [USER]: { read: true, write: true },
        "role:editors": { write: false, update: true, delete: false },
      },
    });
  });

  it("data より専用列を優先する", () => {
    const data = {
      objectId: "zzzzzzzzzz",
      createdAt: "x",
      updatedAt: "x",
      _public_read: false,
    };
    expect(fromCacheRow({ ...CACHE_ROW, data })).toMatchObject({
      ...BASE,
      _public_read: true,
    });
  });
});

describe("fromSheetRow", () => {
  it("シートの行を応答に変換できる", () => {
    const values = { ...BASE, title: "hello", _public_read: true };
    expect(
      toParseObject(fromSheetRow({ objectId: BASE.objectId, values })),
    ).toEqual({ ...BASE, title: "hello", ACL: PUBLIC_READ });
  });

  it("ACL セルがすべて空なら空の ACL になる", () => {
    expect(
      toParseObject(fromSheetRow({ objectId: BASE.objectId, values: {} })),
    ).toEqual({ objectId: BASE.objectId, ACL: {} });
  });
});

describe("userToParseObject", () => {
  const visible = {
    ...BASE,
    username: "alice",
    email: "alice@example.com",
    emailVerified: true,
  };
  const authData = { auth0: { id: "auth0|dummy" } };
  const values = {
    ...visible,
    authData,
    _password_hash: "dummy",
    _public_read: true,
  };

  it("本人には authData を返し、_password_hash は返さない", () => {
    expect(userToParseObject(values, { forOwner: true })).toEqual({
      ...visible,
      authData,
      ACL: PUBLIC_READ,
    });
  });

  it("本人以外には email と authData を返さない", () => {
    expect(userToParseObject(values, { forOwner: false })).toEqual({
      ...BASE,
      username: "alice",
      emailVerified: true,
      ACL: PUBLIC_READ,
    });
  });

  it("本人以外は keys で指定しても email、authData、 _password_hash を得られない", () => {
    expect(
      userToParseObject(values, {
        forOwner: false,
        keys: ["username", "email", "authData", "_password_hash"],
      }),
    ).toEqual({ ...BASE, username: "alice", ACL: PUBLIC_READ });
  });
});
