import {
  ACL_OPERATIONS,
  ACL_SUBJECTS,
  aclColumn,
  type AclOperation,
} from "@sheetdb/shared";
import { describe, expect, it } from "vitest";
import type { AclColumns } from "./convert.ts";
import {
  assertCan,
  canDelete,
  canRead,
  canUpdate,
  evaluateAcl,
  type Principal,
} from "./evaluate.ts";

const USER = "user000001";
const master: Principal = { isMaster: true, groups: new Set() };
const anonymous: Principal = { isMaster: false, groups: new Set() };
const user: Principal = { ...anonymous, userObjectId: USER };
const member: Principal = {
  isMaster: false,
  userObjectId: "user000002",
  groups: new Set(["staff", "editors"]),
};
const principals = { master, anonymous, user, member };

/** 1 つの主体に 1 つの操作だけを許可する ACL。 */
const grant = (
  subject: (typeof ACL_SUBJECTS)[number],
  op: AclOperation,
): Partial<AclColumns> => ({
  [aclColumn(subject, op)]: {
    public: true,
    users: ["other00001", USER],
    groups: ["admins", "editors"],
  }[subject],
});

/** 型の合わない値を渡すためのヘルパー。 */
const malformed = (values: Record<string, unknown>) =>
  values as Partial<AclColumns>;

const allowed = {
  public: ["master", "anonymous", "user", "member"],
  users: ["master", "user"],
  groups: ["master", "member"],
};

const cases = ACL_SUBJECTS.flatMap((subject) =>
  ACL_OPERATIONS.flatMap((granted) =>
    ACL_OPERATIONS.map((op) => ({ subject, granted, op })),
  ),
);

describe("evaluateAcl", () => {
  it.each(cases)(
    "$subject に $granted を許可した行の $op",
    ({ subject, granted, op }) => {
      const result = Object.entries(principals)
        .filter(([, p]) => evaluateAcl(grant(subject, granted), op, p))
        .map(([name]) => name);

      expect(result).toEqual(granted === op ? allowed[subject] : ["master"]);
    },
  );

  it.each(ACL_OPERATIONS)("空の ACL の %s はマスターキーだけ許可する", (op) => {
    expect(evaluateAcl({}, op, master)).toBe(true);
    for (const principal of [anonymous, user, member]) {
      expect(evaluateAcl({}, op, principal)).toBe(false);
    }
  });

  it("いずれかの主体で許可されれば許可する", () => {
    const acl = {
      _public_read: false,
      _groups_read: ["admins"],
      _users_read: [USER],
    };

    expect(evaluateAcl(acl, "read", user)).toBe(true);
    expect(evaluateAcl(acl, "read", member)).toBe(false);
  });

  it("マスターキー → public → groups → users の順に、許可された時点で止める", () => {
    const read: string[] = [];
    const evaluate = (values: Partial<AclColumns>, principal: Principal) => {
      read.length = 0;
      const acl = new Proxy(values, {
        get: (target, name, receiver) => {
          read.push(String(name));
          return Reflect.get(target, name, receiver) as unknown;
        },
      });
      evaluateAcl(acl, "read", principal);
      return [...read];
    };

    expect(evaluate({}, master)).toEqual([]);
    expect(evaluate(grant("public", "read"), member)).toEqual(["_public_read"]);
    expect(evaluate(grant("groups", "read"), member)).toEqual([
      "_public_read",
      "_groups_read",
    ]);
    expect(evaluate(grant("users", "read"), user)).toEqual([
      "_public_read",
      "_groups_read",
      "_users_read",
    ]);
  });

  it("匿名の主体は、グループが渡されても groups で許可しない", () => {
    const principal = { isMaster: false, groups: new Set(["editors"]) };

    expect(evaluateAcl(grant("groups", "read"), "read", principal)).toBe(false);
  });

  it("名前と objectId は大文字小文字を区別して完全一致で比べる", () => {
    const acl = {
      _groups_read: ["Staff", "staff2"],
      _users_read: ["USER000002"],
    };

    expect(evaluateAcl(acl, "read", member)).toBe(false);
  });

  it.each([
    { _public_read: "TRUE" },
    { _public_read: 1 },
    { _groups_read: "staff" },
    { _groups_read: { staff: true } },
    { _groups_read: null },
    { _users_read: "user000002" },
    { _users_read: "xuser000002x" },
    { _users_read: [["user000002"]] },
  ])("型の合わない値 %j は権限なし", (values) => {
    expect(evaluateAcl(malformed(values), "read", member)).toBe(false);
  });

  it("型の合わない値があっても、他の主体の許可は有効", () => {
    const acl = malformed({
      _public_read: "x",
      _groups_read: 1,
      _users_read: [USER],
    });

    expect(evaluateAcl(acl, "read", user)).toBe(true);
  });
});

it("canRead / canUpdate / canDelete は対応する操作を評価する", () => {
  const check = (op: AclOperation) => {
    const acl = grant("users", op);
    return [canRead(acl, user), canUpdate(acl, user), canDelete(acl, user)];
  };

  expect(check("read")).toEqual([true, false, false]);
  expect(check("update")).toEqual([false, true, false]);
  expect(check("delete")).toEqual([false, false, true]);
});

describe("assertCan", () => {
  it.each(ACL_OPERATIONS)("%s を許可しなければ 101 を投げる", (op) => {
    expect(() => assertCan({}, op, user)).toThrow(
      expect.objectContaining({ code: 101 }),
    );
  });

  it("許可されていれば何も投げない", () => {
    expect(() =>
      assertCan(grant("users", "update"), "update", user),
    ).not.toThrow();
    expect(() => assertCan({}, "delete", master)).not.toThrow();
  });
});
