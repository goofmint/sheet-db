import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { createApp } from "../app.ts";
import { createSession, getSession } from "../auth/index.ts";
import { ingestSheet } from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { cacheRows, cacheSheets, configs, sessions } from "../db/schema.ts";
import { setSheetWriterDependencies } from "../do/index.ts";
import type { Bindings } from "../env.ts";
import { ensureDefaultSheets, readSheet } from "../sheets/index.ts";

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
const app = createApp();
const master = { "X-Parse-Master-Key": MASTER_KEY };
const ALICE = "alice00001";
const BOB = "bob0000001";
const STAFF = "staff00001";
const ACL = { "*": { read: true, write: true } };

type Headers = Record<string, string>;
let fake: ReturnType<typeof fakeClient>;

async function send(
  method: string,
  path: string,
  { headers = {}, body }: { headers?: Headers; body?: unknown } = {},
) {
  const ctx = createExecutionContext();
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
    ctx,
  );
  const json: Record<string, unknown> = await res.json();
  await waitOnExecutionContext(ctx);
  return {
    status: res.status,
    location: res.headers.get("location"),
    body: json,
  };
}

async function login(userObjectId: string): Promise<Headers> {
  const { token } = await createSession(db, { userObjectId, ttlSeconds: 60 });
  return { "X-Parse-Session-Token": token };
}

const idsIn = async (sheetName: string) =>
  (await readSheet(fake.client, sheetName)).rows.map((row) => row.objectId);

beforeEach(async () => {
  for (const table of [cacheRows, cacheSheets, configs, sessions]) {
    await db.delete(table);
  }
  // 実際の Google API を呼ばないようにする
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  vi.spyOn(console, "warn").mockReturnValue();
  await setConfig(db, env, "spreadsheet_id", "built-in-classes-test");
  fake = fakeClient({ _Users: sheet(), _Groups: sheet() });
  await ensureDefaultSheets(fake.client);
  for (const name of ["_Users", "_Groups"]) {
    await ingestSheet(fake.client, db, name, { ttlSeconds: 1800 });
  }
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });
  for (const [objectId, username] of [
    [ALICE, "alice"],
    [BOB, "bob"],
  ]) {
    const body = { objectId, username, password: PASSWORD, ACL };
    expect(
      await send("POST", "/users", { headers: master, body }),
    ).toMatchObject({ status: 201 });
  }
  expect(
    await send("POST", "/roles", {
      headers: master,
      body: { objectId: STAFF, name: "staff", users: [ALICE], ACL },
    }),
  ).toMatchObject({ status: 201 });
});
afterEach(() => {
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

describe("/users、/roles と同じ応答を返す", () => {
  it.each<[string, string, string, unknown?]>([
    ["GET", "_User", "?order=username&count=1"],
    ["GET", "_User", '?where={"email":"a@example.com"}'],
    ["GET", "_User", `/${ALICE}?keys=username`],
    ["GET", "_User", "/missing001"],
    ["GET", "_User", "/me"],
    ["POST", "_User", "", { password: PASSWORD }],
    ["POST", "_User", "", { username: "alice", password: PASSWORD }],
    ["PUT", "_User", `/${BOB}`, { nickname: "B" }],
    ["PUT", "_User", `/${ALICE}`, { username: "bob" }],
    ["DELETE", "_User", `/${BOB}`],
    ["GET", "_Role", "?count=1"],
    ["GET", "_Role", `?where={"users":"${ALICE}"}`],
    ["GET", "_Role", `/${STAFF}`],
    ["GET", "_Role", "/missing001"],
    ["POST", "_Role", "", { name: "no-acl" }],
    ["POST", "_Role", "", { name: "staff", ACL }],
    ["PUT", "_Role", `/${STAFF}`, { users: { __op: "Batch", ops: [] } }],
    ["DELETE", "_Role", "/missing001"],
  ])("%s /classes/%s%s %j", async (method, className, rest, body) => {
    const direct = className === "_User" ? "/users" : "/roles";
    for (const headers of [{}, await login(ALICE)]) {
      const expected = await send(method, `${direct}${rest}`, {
        headers,
        body,
      });
      expect(
        await send(method, `/classes/${className}${rest}`, { headers, body }),
      ).toEqual(expected);
    }
  });
});

describe("/classes/_User", () => {
  it("作成はサインアップになり、Location は /users を指す", async () => {
    const { status, body, location } = await send("POST", "/classes/_User", {
      body: { username: "carol", password: PASSWORD },
    });

    expect(status).toBe(201);
    expect(location).toBe(`/parse/users/${String(body.objectId)}`);
    expect(await getSession(db, String(body.sessionToken))).toMatchObject({
      userObjectId: body.objectId,
    });
    expect(JSON.stringify(fake.cells("_Users"))).not.toContain(PASSWORD);
  });

  it("本人は更新でき、本人以外は ACL で許可されていても 206", async () => {
    const path = `/classes/_User/${ALICE}`;
    const body = { nickname: "Al" };

    expect(
      await send("PUT", path, { headers: await login(BOB), body }),
    ).toMatchObject({ status: 400, body: { code: 206 } });
    const updated = await send("PUT", path, {
      headers: await login(ALICE),
      body,
    });
    expect(updated.status).toBe(200);
    expect(Object.keys(updated.body)).toEqual(["updatedAt"]);
    expect((await send("GET", path)).body).toMatchObject(body);
  });

  it("削除するとセッションも失効する", async () => {
    const headers = await login(ALICE);

    expect(
      await send("DELETE", `/classes/_User/${ALICE}`, { headers }),
    ).toMatchObject({ status: 200, body: {} });
    expect(await idsIn("_Users")).toEqual([BOB]);
    expect(
      await getSession(db, String(headers["X-Parse-Session-Token"])),
    ).toBeUndefined();
  });

  it("_method で上書きした GET も検索になる", async () => {
    const { status, body } = await send("POST", "/classes/_User", {
      body: { _method: "GET", where: { username: "bob" }, keys: "username" },
    });

    expect(status).toBe(200);
    expect(body.results).toMatchObject([{ objectId: BOB, username: "bob" }]);
  });
});

it("/classes/_Role は、作成・取得・更新・削除をグループとして処理する", async () => {
  const created = await send("POST", "/classes/_Role", {
    body: { name: "editors", roles: ["staff"], ACL },
  });
  const path = `/classes/_Role/${String(created.body.objectId)}`;
  expect(created.status).toBe(201);
  expect(created.location).toBe(
    `/parse/roles/${String(created.body.objectId)}`,
  );

  const users = {
    __op: "AddRelation",
    objects: [{ __type: "Pointer", className: "_User", objectId: BOB }],
  };
  expect((await send("PUT", path, { body: { users } })).status).toBe(200);
  const { body } = await send("GET", path);
  expect(body).toMatchObject({
    name: "editors",
    users: [BOB],
    roles: ["staff"],
  });
  expect(body).not.toHaveProperty("groups");

  expect(await send("DELETE", path)).toMatchObject({ status: 200, body: {} });
  expect(await idsIn("_Groups")).toEqual([STAFF]);
});

describe("予約フィールドへの原子操作", () => {
  const targets = ["objectId", "createdAt", "updatedAt", "ACL"];
  const operation = { __op: "Delete" };

  it.each(
    ["/users", "/classes/_User", "/roles", "/classes/_Role"].flatMap((path) =>
      targets.map((field) => [path, field] as const),
    ),
  )("%s の作成と更新で、%s への指定は 105", async (path, field) => {
    const objectId = /users|_User/.test(path) ? ALICE : STAFF;
    const input = { name: "new", username: "new", password: PASSWORD, ACL };
    const before = structuredClone([
      fake.cells("_Users"),
      fake.cells("_Groups"),
    ]);

    for (const [method, target, body] of [
      ["POST", path, { ...input, [field]: operation }],
      ["PUT", `${path}/${objectId}`, { [field]: operation }],
    ] as const) {
      expect(
        await send(method, target, { headers: master, body }),
      ).toMatchObject({ status: 400, body: { code: 105 } });
    }
    expect([fake.cells("_Users"), fake.cells("_Groups")]).toEqual(before);
  });
});

it.each(["_Users", "_user", "_User2", "_Files", "_"])(
  "その他の _ 始まりのクラス名 %s は、どのメソッドでも 103",
  async (className) => {
    for (const [method, rest, body] of [
      ["GET", ""],
      ["GET", `/${ALICE}`],
      ["POST", "", { a: 1 }],
      ["PUT", `/${ALICE}`, { a: 1 }],
      ["DELETE", `/${ALICE}`],
    ] as const) {
      expect(
        await send(method, `/classes/${className}${rest}`, {
          headers: master,
          body,
        }),
      ).toMatchObject({ status: 400, body: { code: 103 } });
    }
  },
);

it("エンコードしたクラス名も、一般のクラスとして処理しない", async () => {
  expect(await send("GET", `/classes/%5FUser/${ALICE}`)).toEqual(
    await send("GET", `/users/${ALICE}`),
  );
  expect(
    await send("PUT", `/classes/%255FUser/${ALICE}`, {
      headers: master,
      body: { a: 1 },
    }),
  ).toMatchObject({ status: 400, body: { code: 103 } });
});
