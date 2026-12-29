import {
  ACL_OPERATIONS,
  aclColumn,
  isAclColumn,
  type AclOperation,
  type ParseAcl,
  type ParseAclEntry,
} from "@sheetdb/shared";
import { z } from "zod";
import { fromZodError } from "../errors/index.ts";
import { isValidObjectId, objectIdSchema } from "../parse/index.ts";

/** シートの ACL 9 カラムの値（設計 §2.1）。配列は重複なし・コード単位順。 */
export type AclColumns = Record<`_public_${AclOperation}`, boolean> &
  Record<`_users_${AclOperation}` | `_groups_${AclOperation}`, string[]>;

const PUBLIC_KEY = "*";
const ROLE_PREFIX = "role:";

/** グループ名に使える文字。Parse SDK の `Parse.Role` の制約に合わせる。 */
export const groupNameSchema = z
  .string()
  .regex(
    /^[0-9A-Za-z_\- ]+$/,
    "Must contain only alphanumeric characters, _, -, and spaces",
  );
/** ACL のキーに書くグループ名。使える文字は `groupNameSchema` と同じ。 */
const roleKeySchema = z.string().regex(/^role:[0-9A-Za-z_\- ]+$/);

const flag = z.boolean().exactOptional();

const INVALID_KEY_MESSAGE = 'ACL key must be "*", an objectId or "role:<name>"';

/** クライアントが送る Parse 形式 ACL のスキーマ（設計 §3.1）。 */
export const parseAclSchema = z
  .unknown()
  .superRefine((input, ctx) => {
    // z.record は `__proto__` をエラーにせず取り除くため、先に調べる。
    if (
      typeof input === "object" &&
      input !== null &&
      Object.hasOwn(input, "__proto__")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["__proto__"],
        message: INVALID_KEY_MESSAGE,
      });
    }
  })
  .pipe(
    z.record(
      z.union([z.literal(PUBLIC_KEY), objectIdSchema, roleKeySchema]),
      z.strictObject({ read: flag, write: flag, update: flag, delete: flag }),
      {
        error: ({ code }) =>
          code === "invalid_key" ? INVALID_KEY_MESSAGE : undefined,
      },
    ),
  );

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function isAllowed(entry: ParseAclEntry, operation: AclOperation): boolean {
  if (operation === "read") return entry.read ?? false;
  return entry[operation] ?? entry.write ?? false;
}

/**
 * Parse 形式の ACL を 9 カラムの値に変換する。
 *
 * `write` は update と delete に展開し、`update` / `delete` の指定があればそちらを
 * 優先する。キーの形式は検証しないので、外部からの入力は先に `normalizeAcl()` を通す。
 */
export function aclToColumns(acl: ParseAcl): AclColumns {
  const entries = Object.entries(acl);
  const keysAllowed = (operation: AclOperation) =>
    entries
      .filter(([, entry]) => isAllowed(entry, operation))
      .map(([key]) => key);

  const columns = splitAclColumns({}).acl;
  for (const operation of ACL_OPERATIONS) {
    const keys = keysAllowed(operation);
    columns[aclColumn("public", operation)] = keys.includes(PUBLIC_KEY);
    columns[aclColumn("users", operation)] = uniqueSorted(
      keys.filter((key) => key !== PUBLIC_KEY && !key.startsWith(ROLE_PREFIX)),
    );
    columns[aclColumn("groups", operation)] = uniqueSorted(
      keys
        .filter((key) => key.startsWith(ROLE_PREFIX))
        .map((key) => key.slice(ROLE_PREFIX.length)),
    );
  }
  return columns;
}

/** 1 主体分の許可を Parse 形式にする。権限が 1 つも無ければ undefined。 */
function toEntry(
  allowed: Record<AclOperation, boolean>,
): ParseAclEntry | undefined {
  const { read, update, delete: remove } = allowed;
  if (!read && !update && !remove) return undefined;
  return {
    ...(read && { read }),
    ...(update && remove && { write: true }),
    ...(update !== remove && { write: false, update, delete: remove }),
  };
}

/**
 * 9 カラムの値を Parse 形式の ACL に変換する。欠けたカラムは権限なしとして扱い、
 * 権限を持たない主体は出力しない。
 *
 * `objectId` の形式でない `_users_*` の値は無視する。シートに直接書かれた `*` や
 * `role:x` を、全員やグループへの許可として返さないため。
 * グループ名は、実際に効く権限を隠さないよう、入力で使えない文字を含んでも出力する。
 */
export function columnsToAcl(columns: {
  readonly [K in keyof AclColumns]?: Readonly<AclColumns[K]> | undefined;
}): ParseAcl {
  const entries: [string, ParseAclEntry][] = [];
  const add = (key: string, isGranted: (op: AclOperation) => boolean) => {
    const entry = toEntry({
      read: isGranted("read"),
      update: isGranted("update"),
      delete: isGranted("delete"),
    });
    if (entry) entries.push([key, entry]);
  };
  const addMembers = (
    subject: "users" | "groups",
    toKey: (member: string) => string | undefined,
  ) => {
    const granted = {
      read: new Set(columns[aclColumn(subject, "read")]),
      update: new Set(columns[aclColumn(subject, "update")]),
      delete: new Set(columns[aclColumn(subject, "delete")]),
    };
    const members = ACL_OPERATIONS.flatMap((op) => [...granted[op]]);
    for (const member of uniqueSorted(members)) {
      const key = toKey(member);
      if (key !== undefined) add(key, (op) => granted[op].has(member));
    }
  };

  add(PUBLIC_KEY, (op) => columns[aclColumn("public", op)] ?? false);
  addMembers("users", (id) => (isValidObjectId(id) ? id : undefined));
  addMembers("groups", (name) => `${ROLE_PREFIX}${name}`);
  return Object.fromEntries(entries);
}

/**
 * クライアントが送った ACL を検証し、`columnsToAcl()` の出力と同じ正規形にする。
 * 不正な入力は `ParseError`（型の不一致は 111、それ以外は 142）を投げる。
 */
export function normalizeAcl(input: unknown): ParseAcl {
  const result = parseAclSchema.safeParse(input);
  if (!result.success) throw fromZodError(result.error);
  return columnsToAcl(aclToColumns(result.data));
}

/**
 * 行の値を ACL カラムとそれ以外に分ける。
 * 欠けている値や型の合わない値は、権限なし（false / 空配列）として扱う。
 */
export function splitAclColumns(values: Readonly<Record<string, unknown>>): {
  acl: AclColumns;
  rest: Record<string, unknown>;
} {
  const flagOf = (op: AclOperation) => values[aclColumn("public", op)] === true;
  const listOf = (subject: "users" | "groups", op: AclOperation) => {
    const value = values[aclColumn(subject, op)];
    return Array.isArray(value)
      ? uniqueSorted(value.filter((item) => typeof item === "string"))
      : [];
  };
  return {
    acl: {
      _public_read: flagOf("read"),
      _public_update: flagOf("update"),
      _public_delete: flagOf("delete"),
      _users_read: listOf("users", "read"),
      _users_update: listOf("users", "update"),
      _users_delete: listOf("users", "delete"),
      _groups_read: listOf("groups", "read"),
      _groups_update: listOf("groups", "update"),
      _groups_delete: listOf("groups", "delete"),
    },
    rest: Object.fromEntries(
      Object.entries(values).filter(([name]) => !isAclColumn(name)),
    ),
  };
}

/** `splitAclColumns()` の逆。`rest` に ACL カラムがあっても `acl` を優先する。 */
export function mergeAclColumns(
  rest: Readonly<Record<string, unknown>>,
  acl: AclColumns,
): Record<string, unknown> {
  return { ...rest, ...acl };
}
