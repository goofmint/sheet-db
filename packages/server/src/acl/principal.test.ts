import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { groupSeeder } from "../../test/seed-groups.ts";
import { createApp } from "../app.ts";
import { createSession } from "../auth/index.ts";
import { dropSheetCache } from "../cache/index.ts";
import { createDb } from "../db/index.ts";
import { sessions } from "../db/schema.ts";
import type { Bindings } from "../env.ts";
import { createParseApi } from "../parse-api.ts";
import { assertCan } from "./evaluate.ts";
import { principalFromContext, type ResolveGroups } from "./principal.ts";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
const USER = "user000001";
const env: Bindings = {
  DB: testEnv.DB,
  SHEET_WRITER: testEnv.SHEET_WRITER,
  APPLICATION_ID: APP_ID,
  MASTER_KEY,
};
const db = createDb(testEnv.DB);

const seedGroups = groupSeeder(db);

const resolveGroups = vi.fn<ResolveGroups>();

const api = createParseApi();
api.get("/principal", async (c) => {
  const principal = await principalFromContext(c, { resolveGroups });
  return c.json({ ...principal, groups: [...principal.groups] });
});
api.get("/default", async (c) => {
  const principal = await principalFromContext(c);
  return c.json({ ...principal, groups: [...principal.groups] });
});
api.get("/twice", async (c) => {
  const [first, second] = await Promise.all([
    principalFromContext(c, { resolveGroups }),
    principalFromContext(c, { resolveGroups }),
  ]);
  const third = await principalFromContext(c);
  return c.json({ same: first === second && second === third });
});
api.get("/editors-only", async (c) => {
  const principal = await principalFromContext(c, { resolveGroups });
  assertCan({ _groups_read: ["editors"] }, "read", principal);
  return c.json({});
});
const app = createApp({ parseApi: api });

async function get(path: string, headers: Record<string, string> = {}) {
  const res = await app.request(
    `/parse${path}`,
    { headers: { "X-Parse-Application-Id": APP_ID, ...headers } },
    env,
  );
  return { status: res.status, body: await res.json() };
}

async function login() {
  const { token } = await createSession(db, {
    userObjectId: USER,
    ttlSeconds: 60,
  });
  return { "X-Parse-Session-Token": token };
}

beforeEach(async () => {
  await db.delete(sessions);
  await dropSheetCache(db, "_Groups");
  resolveGroups.mockReset().mockResolvedValue(new Set(["editors"]));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("principalFromContext", () => {
  it("セッションのユーザーと所属グループを返す", async () => {
    expect(await get("/principal", await login())).toEqual({
      status: 200,
      body: { isMaster: false, userObjectId: USER, groups: ["editors"] },
    });
    expect(resolveGroups.mock.calls).toEqual([[USER]]);
  });

  it("resolveGroups を省略すると、_Groups のキャッシュから解決する", async () => {
    await seedGroups([{ name: "editors", users: [USER] }]);

    expect(await get("/default", await login())).toEqual({
      status: 200,
      body: { isMaster: false, userObjectId: USER, groups: ["editors"] },
    });
  });

  it("_Groups を読めなければ、所属なしにせずエラーを返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(await get("/default", await login())).toMatchObject({
      status: 500,
      body: { code: 1 },
    });
  });

  it("匿名とマスターキーでは _Groups を読まない", async () => {
    // キャッシュが無いため、読みに行けば上のテストと同じく 500 になる
    expect((await get("/default")).status).toBe(200);
    expect(
      (
        await get("/default", {
          ...(await login()),
          "X-Parse-Master-Key": MASTER_KEY,
        })
      ).status,
    ).toBe(200);
  });

  it("匿名とマスターキーではグループを解決しない", async () => {
    expect(await get("/principal")).toEqual({
      status: 200,
      body: { isMaster: false, groups: [] },
    });
    expect(
      await get("/principal", {
        ...(await login()),
        "X-Parse-Master-Key": MASTER_KEY,
      }),
    ).toEqual({ status: 200, body: { isMaster: true, groups: [] } });
    expect(resolveGroups).not.toHaveBeenCalled();
  });

  it("無効なセッションは匿名にせず 209", async () => {
    expect(
      await get("/principal", { "X-Parse-Session-Token": "invalid" }),
    ).toMatchObject({ status: 400, body: { code: 209 } });
  });

  it("同じリクエストでは、並行して呼んでも 1 回だけ解決する", async () => {
    expect(await get("/twice", await login())).toEqual({
      status: 200,
      body: { same: true },
    });
    expect(resolveGroups).toHaveBeenCalledTimes(1);
  });

  it("リクエストをまたいで結果を再利用しない", async () => {
    const headers = await login();
    await get("/principal", headers);
    resolveGroups.mockResolvedValue(new Set());

    expect(await get("/principal", headers)).toMatchObject({
      body: { groups: [] },
    });
  });

  it("assertCan の拒否は HTTP 404 / コード 101 になる", async () => {
    expect(await get("/editors-only")).toMatchObject({
      status: 404,
      body: { code: 101 },
    });
    expect((await get("/editors-only", await login())).status).toBe(200);
  });
});
