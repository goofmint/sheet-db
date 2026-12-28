import { CONFIG_DEFAULTS, type ParseAcl } from "@sheetdb/shared";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { ConfigError, setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs } from "../db/schema.ts";
import { ParseError } from "../errors/index.ts";
import { RESERVED_COLUMN_METADATA, validateObject } from "../schema/index.ts";
import {
  columnsToAcl,
  loadDefaultAcl,
  mergeAclColumns,
  resolveCreateAcl,
} from "./index.ts";

const db = createDb(env.DB);
const OWNER = "user000001";
const defaultAcl: ParseAcl = { "role:editors": { read: true, write: true } };

const resolve = (
  bodyAcl: unknown,
  sheetName = "Posts",
  ownerObjectId?: string,
) =>
  columnsToAcl(
    resolveCreateAcl({
      bodyAcl,
      sheetName,
      defaultAcl,
      ...(ownerObjectId !== undefined && { ownerObjectId }),
    }),
  );

describe("resolveCreateAcl", () => {
  it.each([undefined, null])("ACL が %s なら既定 ACL を使う", (bodyAcl) => {
    expect(resolve(bodyAcl)).toEqual(defaultAcl);
  });

  it("送られた ACL を既定 ACL と結合せずに使う", () => {
    const acl = { [OWNER]: { read: true } };

    expect(resolve(acl)).toEqual(acl);
  });

  it("空の ACL は権限なしとして扱い、既定 ACL で補わない", () => {
    expect(resolve({})).toEqual({});
  });

  it.each([
    ["空", {}, {}],
    [
      "他の主体",
      { "role:admin": { read: true } },
      { "role:admin": { read: true } },
    ],
    ["本人の権限を外す指定", { [OWNER]: { read: false, write: false } }, {}],
  ])("_Users では、送られた ACL が%sでも本人の権限を加える", (_, acl, rest) => {
    expect(resolve(acl, "_Users", OWNER)).toEqual({
      ...rest,
      [OWNER]: { read: true, write: true },
    });
  });

  it.each([
    ["不正なキー", { bad: { read: true } }, 142],
    ["真偽値でない値", { "*": { read: "yes" } }, 111],
    ["オブジェクトでない値", "public", 111],
  ])("送られた ACL が%sなら ParseError にする", (_, bodyAcl, code) => {
    expect(() => resolve(bodyAcl)).toThrow(ParseError);
    expect(() => resolve(bodyAcl)).toThrow(expect.objectContaining({ code }));
  });

  it.each([undefined, null])(
    "_Users で ACL が %s なら本人の書き込みと public read にする",
    (bodyAcl) => {
      expect(
        resolveCreateAcl({
          bodyAcl,
          sheetName: "_Users",
          defaultAcl,
          ownerObjectId: OWNER,
        }),
      ).toEqual({
        _public_read: true,
        _public_update: false,
        _public_delete: false,
        _users_read: [OWNER],
        _users_update: [OWNER],
        _users_delete: [OWNER],
        _groups_read: [],
        _groups_update: [],
        _groups_delete: [],
      });
    },
  );

  it("_Users で本人の objectId が無ければ例外にする", () => {
    expect(() => resolve(undefined, "_Users")).toThrow("ownerObjectId");
    expect(() => resolve({}, "_Users")).toThrow("ownerObjectId");
  });

  it("結果を合成してから検証すると、予約カラムの既定値 false に置き換わらない", () => {
    const acl = resolveCreateAcl({
      bodyAcl: undefined,
      sheetName: "Posts",
      defaultAcl: CONFIG_DEFAULTS.default_acl,
    });

    expect(
      validateObject(
        mergeAclColumns({ objectId: "post000001" }, acl),
        RESERVED_COLUMN_METADATA,
        { mode: "create" },
      ),
    ).toMatchObject({
      ok: true,
      values: {
        _public_read: true,
        _public_update: true,
        _public_delete: true,
      },
    });
  });
});

describe("loadDefaultAcl", () => {
  beforeEach(async () => {
    await db.delete(configs);
  });

  it("設定が無ければ public read / write を返す", async () => {
    expect(await loadDefaultAcl(db, {})).toEqual({
      "*": { read: true, write: true },
    });
  });

  it("保存された設定を返す", async () => {
    await setConfig(db, {}, "default_acl", defaultAcl);

    expect(await loadDefaultAcl(db, {})).toEqual(defaultAcl);
  });

  it.each(['{"<creator>":{"read":true}}', '{"*":{"read":"yes"}}', "{broken"])(
    "不正な設定 %s は、値を含まない ConfigError にする",
    async (value) => {
      await db
        .insert(configs)
        .values({ key: "default_acl", value, createdAt: 1, updatedAt: 1 });

      await expect(loadDefaultAcl(db, {})).rejects.toThrow(
        new ConfigError("設定 default_acl の値が不正です"),
      );
    },
  );
});
