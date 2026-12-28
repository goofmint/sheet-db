import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import {
  ACL_OPERATIONS,
  type AclOperation,
  RESERVED_COLUMNS,
} from "@sheetdb/shared";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { principalFromContext } from "../acl/index.ts";
import { createApp } from "../app.ts";
import { createSession, hashPassword } from "../auth/index.ts";
import { ingestSheet } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs, sessions } from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";
import type { CellValue } from "../sheets/values.ts";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const PASSWORD = crypto.randomUUID();
const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  MASTER_KEY,
  CONFIG_ENCRYPTION_KEY: btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  ),
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: crypto.randomUUID(),
};
const db = createDb(testEnv.DB);

const TIME = "2026-01-01T00:00:00.000Z";
const NOW = new Date("2026-12-28T00:00:00.000Z");
const SESSION_TTL = 60;
const NOT_FOUND = { status: 404, body: { code: 101 } };
const INVALID_SESSION = { status: 400, body: { code: 209 } };

type Headers = Record<string, string>;

const USERS = {
  // admins のメンバー。admins を子に持つ editors の権限も得る
  ann: "ann0000001",
  // editors のメンバー。editors を子に持つ viewers の権限も得る
  ben: "ben0000001",
  // viewers だけのメンバー
  cat: "cat0000001",
  // どのグループにも所属しない
  dan: "dan0000001",
};
const GROUPS = [
  { name: "admins", users: [USERS.ann], groups: [] },
  { name: "editors", users: [USERS.ben], groups: ["admins"] },
  { name: "viewers", users: [USERS.cat], groups: ["editors"] },
];
const PRINCIPALS = ["anonymous", "ann", "ben", "cat", "dan", "master"] as const;
type PrincipalName = (typeof PRINCIPALS)[number];

/** 行の ACL の与え方と、それで許可される主体（マスターキーを除く）。 */
const GRANTS: {
  label: string;
  /** 行の objectId の接頭辞。 */
  prefix: string;
  cell: (op: AclOperation) => Record<string, CellValue>;
  allowed: PrincipalName[];
}[] = [
  {
    label: "_public_*",
    prefix: "pub",
    cell: (op) => ({ [`_public_${op}`]: true }),
    allowed: ["anonymous", "ann", "ben", "cat", "dan"],
  },
  {
    label: "_users_*（ann）",
    prefix: "usr",
    cell: (op) => ({ [`_users_${op}`]: JSON.stringify([USERS.ann]) }),
    allowed: ["ann"],
  },
  {
    label: "_groups_*（editors）",
    prefix: "edi",
    cell: (op) => ({ [`_groups_${op}`]: '["editors"]' }),
    allowed: ["ann", "ben"],
  },
  {
    // ann は 2 段先なので含まない
    label: "_groups_*（viewers）",
    prefix: "vie",
    cell: (op) => ({ [`_groups_${op}`]: '["viewers"]' }),
    allowed: ["ben", "cat"],
  },
  {
    label: "_groups_*（存在しないグループ）",
    prefix: "gho",
    cell: (op) => ({ [`_groups_${op}`]: '["ghosts"]' }),
    allowed: [],
  },
  { label: "ACL なし", prefix: "non", cell: () => ({}), allowed: [] },
];

/** `op` だけを許可した行の objectId（10 文字）。 */
const idOf = (prefix: string, op: AclOperation) =>
  `${prefix}${op}`.padEnd(10, "0");

const COLUMNS = [...RESERVED_COLUMNS, "title"];
const line = (values: Record<string, CellValue>): CellValue[] =>
  COLUMNS.map((column) => values[column] ?? "");

let passwordHash: string;
let fake: ReturnType<typeof fakeClient>;

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});
beforeEach(async () => {
  // セッションとキャッシュの期限を固定する。タイマーは実物のまま使う
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  for (const table of [cacheRows, cacheSheets, configs, sessions]) {
    await db.delete(table);
  }
  // 用意していないシートへのアクセスで、実際の API を呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  await setConfig(db, env, "spreadsheet_id", "acl-integration-test");

  const base = { createdAt: TIME, updatedAt: TIME };
  fake = fakeClient({
    Todo: sheet([
      [...COLUMNS],
      line({ title: '{"type":"string"}' }),
      ...GRANTS.flatMap(({ prefix, cell }) =>
        ACL_OPERATIONS.map((op) =>
          line({
            ...base,
            objectId: idOf(prefix, op),
            title: "before",
            ...cell(op),
          }),
        ),
      ),
    ]),
    _Groups: sheet(),
    _Users: sheet([
      ["objectId", "createdAt", "updatedAt", "username", "_password_hash"],
      [],
      [USERS.ann, TIME, TIME, "ann", passwordHash],
    ]),
  });
  for (const name of ["Todo", "_Users"]) {
    await ingestSheet(fake.client, db, name, { ttlSeconds: 1800 });
  }
  await seedGroups(GROUPS);
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });
});
afterEach(() => {
  setSheetWriterDependencies();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function send(
  method: string,
  path: string,
  { headers = {}, body }: { headers?: Headers; body?: unknown } = {},
  app = createApp(),
) {
  const res = await app.request(
    `/parse${path}`,
    {
      method,
      headers: {
        "X-Parse-Application-Id": APP_ID,
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...headers,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    },
    env,
    createExecutionContext(),
  );
  const json: Record<string, unknown> = await res.json();
  return { status: res.status, body: json };
}

const read = (id: string, headers: Headers) =>
  send("GET", `/classes/Todo/${id}`, { headers });
const update = (id: string, headers: Headers, body: unknown) =>
  send("PUT", `/classes/Todo/${id}`, { headers, body });
const remove = (id: string, headers: Headers) =>
  send("DELETE", `/classes/Todo/${id}`, { headers });

async function headersFor(principal: PrincipalName): Promise<Headers> {
  if (principal === "anonymous") return {};
  if (principal === "master") return { "X-Parse-Master-Key": MASTER_KEY };
  const { token } = await createSession(db, {
    userObjectId: USERS[principal],
    ttlSeconds: SESSION_TTL,
    now: () => NOW,
  });
  return { "X-Parse-Session-Token": token };
}

/** `_Groups` シートを書き換え、本番と同じくセルの JSON を解析して取り込む。 */
async function seedGroups(groups: typeof GROUPS) {
  const cells = fake.cells("_Groups");
  cells.splice(
    0,
    cells.length,
    ["objectId", "name", "users", "groups"],
    ["", '{"type":"string"}', '{"type":"array"}', '{"type":"array"}'],
    ...groups.map(({ name, users, groups: children }, i) => [
      `group${String(i).padStart(5, "0")}`,
      name,
      JSON.stringify(users),
      JSON.stringify(children),
    ]),
  );
  await ingestSheet(fake.client, db, "_Groups", { ttlSeconds: 1800 });
}

const snapshot = () => structuredClone(fake.cells("Todo"));
const titleColumn = COLUMNS.indexOf("title");
const rowIndexOf = (id: string) =>
  fake.cells("Todo").findIndex(([objectId]) => objectId === id);

/** 許可された操作が成功し、対象の行だけがシートで変わることを確かめる。 */
async function expectAllowed(op: AclOperation, id: string, headers: Headers) {
  const expected = snapshot();
  const index = rowIndexOf(id);

  if (op === "read") {
    expect(await read(id, headers)).toMatchObject({
      status: 200,
      body: { objectId: id, title: "before" },
    });
  } else if (op === "update") {
    expect(await update(id, headers, { title: "after" })).toEqual({
      status: 200,
      body: { updatedAt: NOW.toISOString() },
    });
    const row = expected[index] ?? [];
    row[titleColumn] = "after";
    row[COLUMNS.indexOf("updatedAt")] = NOW.toISOString();
  } else {
    expect(await remove(id, headers)).toEqual({ status: 200, body: {} });
    expected[index]?.fill("");
  }
  expect(fake.cells("Todo")).toEqual(expected);
}

/** 拒否された操作が 101 になり、シートが変わらないことを確かめる。 */
async function expectDenied(op: AclOperation, id: string, headers: Headers) {
  const before = snapshot();
  const result =
    op === "read"
      ? await read(id, headers)
      : op === "update"
        ? await update(id, headers, { title: "after" })
        : await remove(id, headers);
  expect(result).toMatchObject(NOT_FOUND);
  expect(fake.cells("Todo")).toEqual(before);
}

describe.each(GRANTS)("$label", ({ prefix, allowed }) => {
  describe.each(PRINCIPALS)("%s", (principal) => {
    it.each(ACL_OPERATIONS)("%s", async (op) => {
      const headers = await headersFor(principal);
      const isMaster = principal === "master";

      // 行ごとに 1 つの操作だけを許可しているので、他の操作の権限は流用できない
      for (const granted of ACL_OPERATIONS) {
        const id = idOf(prefix, granted);
        if (isMaster || (granted === op && allowed.includes(principal))) {
          await expectAllowed(op, id, headers);
        } else {
          await expectDenied(op, id, headers);
        }
      }
    });
  });
});

describe("ACL と所属の変更", () => {
  it("更新した ACL は、次のリクエストから有効になる", async () => {
    const id = idOf("usr", "update");
    const ann = await headersFor("ann");
    const cat = await headersFor("cat");
    await expectDenied("read", id, cat);

    expect(
      await update(id, ann, { ACL: { "role:viewers": { read: true } } }),
    ).toMatchObject({ status: 200 });

    expect(await read(id, cat)).toEqual({
      status: 200,
      body: {
        objectId: id,
        createdAt: TIME,
        updatedAt: NOW.toISOString(),
        title: "before",
        ACL: { "role:viewers": { read: true } },
      },
    });
    // 自分の権限を外したので、もう更新できない
    await expectDenied("update", id, ann);
    await expectDenied("read", id, ann);
  });

  it("所属の変更は、同じセッションの次のリクエストから有効になる", async () => {
    const id = idOf("edi", "read");
    const dan = await headersFor("dan");
    await expectDenied("read", id, dan);

    await seedGroups([{ name: "editors", users: [USERS.dan], groups: [] }]);
    await expectAllowed("read", id, dan);

    await seedGroups(GROUPS);
    await expectDenied("read", id, dan);
  });

  it("_Groups シートが無ければ、所属なしとして評価する", async () => {
    await db.delete(cacheSheets);
    await db.delete(cacheRows);
    await ingestSheet(fake.client, db, "Todo", { ttlSeconds: 1800 });
    await setConfig(db, env, "google_refresh_token", crypto.randomUUID());
    // 値の取得は 400 になり、スプレッドシートのシート一覧にも無い
    const requested: string[] = [];
    vi.mocked(fetch).mockImplementation((input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === "oauth2.googleapis.com") {
        return Promise.resolve(
          Response.json({ access_token: "dummy", expires_in: 3600 }),
        );
      }
      requested.push(decodeURIComponent(url.pathname));
      return Promise.resolve(
        url.pathname.includes("/values/")
          ? Response.json({ error: { code: 400 } }, { status: 400 })
          : Response.json({ properties: { timeZone: "UTC" }, sheets: [] }),
      );
    });
    const ann = await headersFor("ann");

    await expectDenied("read", idOf("edi", "read"), ann);
    expect(requested.some((path) => path.includes("_Groups"))).toBe(true);
    await expectAllowed("read", idOf("usr", "read"), ann);
    await expectAllowed("read", idOf("pub", "read"), ann);
  });
});

describe("グループ所属のメモ化", () => {
  /** `_Groups` の行をキャッシュから読む回数を数える。 */
  function countGroupReads() {
    const counter = { reads: 0 };
    const prepare = testEnv.DB.prepare.bind(testEnv.DB);
    vi.spyOn(testEnv.DB, "prepare").mockImplementation((query) => {
      const statement = prepare(query);
      const bind = statement.bind.bind(statement);
      statement.bind = (...params: unknown[]) => {
        if (query.includes('from "cache_rows"') && params.includes("_Groups")) {
          counter.reads += 1;
        }
        return bind(...params);
      };
      return statement;
    });
    return counter;
  }

  it("リクエスト内で何度評価しても、_Groups は 1 回だけ読む", async () => {
    const api = createParseApi();
    api.get("/probe", async (c) => {
      const parallel = await Promise.all([
        principalFromContext(c),
        principalFromContext(c),
      ]);
      const principals = [...parallel, await principalFromContext(c)];
      return c.json({ groups: principals.map(({ groups }) => [...groups]) });
    });
    const app = createApp({ parseApi: api });
    const headers = await headersFor("ann");
    const counter = countGroupReads();

    const groups = ["admins", "editors"];
    const expected = {
      status: 200,
      body: { groups: [groups, groups, groups] },
    };
    expect(await send("GET", "/probe", { headers }, app)).toEqual(expected);
    expect(counter.reads).toBe(1);

    // リクエストをまたいでは使い回さない
    expect(await send("GET", "/probe", { headers }, app)).toEqual(expected);
    expect(counter.reads).toBe(2);
  });

  it.each([
    ["ann", 1],
    ["anonymous", 0],
    ["master", 0],
  ] as const)(
    "%s の取得では _Groups を %i 回読む",
    async (principal, reads) => {
      const headers = await headersFor(principal);
      const counter = countGroupReads();

      await expectAllowed("read", idOf("pub", "read"), headers);
      expect(counter.reads).toBe(reads);
    },
  );
});

describe("セッション", () => {
  /** 誰でも操作できる行でも、匿名として扱わず 209 になることを確かめる。 */
  async function expectInvalidSession(headers: Headers) {
    const before = snapshot();
    expect(await read(idOf("pub", "read"), headers)).toMatchObject(
      INVALID_SESSION,
    );
    expect(
      await update(idOf("pub", "update"), headers, { title: "after" }),
    ).toMatchObject(INVALID_SESSION);
    expect(await remove(idOf("pub", "delete"), headers)).toMatchObject(
      INVALID_SESSION,
    );
    expect(fake.cells("Todo")).toEqual(before);
  }

  it("期限が切れると 209 になる", async () => {
    const headers = await headersFor("ann");

    vi.setSystemTime(NOW.getTime() + SESSION_TTL * 1000 - 1);
    await expectAllowed("read", idOf("usr", "read"), headers);

    vi.setSystemTime(NOW.getTime() + SESSION_TTL * 1000);
    await expectInvalidSession(headers);
  });

  it("ログインで得たセッションは、ログアウトするまで使える", async () => {
    const id = idOf("edi", "read");
    await expectDenied("read", id, {});

    const login = await send("POST", "/login", {
      body: { username: "ann", password: PASSWORD },
    });
    expect(login).toMatchObject({ status: 200, body: { objectId: USERS.ann } });
    const headers = {
      "X-Parse-Session-Token": String(login.body.sessionToken),
    };
    await expectAllowed("read", id, headers);

    expect(await send("POST", "/logout", { headers })).toEqual({
      status: 200,
      body: {},
    });
    expect(await read(id, headers)).toMatchObject(INVALID_SESSION);
    await expectInvalidSession(headers);
  });

  it("マスターキーがあれば、無効なセッションでも ACL をバイパスする", async () => {
    await expectAllowed("read", idOf("non", "read"), {
      ...(await headersFor("master")),
      "X-Parse-Session-Token": "invalid",
    });
  });
});
