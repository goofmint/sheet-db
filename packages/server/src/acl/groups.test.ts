import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, sheet } from "../../test/fake-sheets-client.ts";
import { groupSeeder } from "../../test/seed-groups.ts";
import { type CacheContext, dropSheetCache } from "../cache/index.ts";
import { createDb } from "../db/index.ts";
import { createGroupResolver, getUserGroups } from "./groups.ts";

const db = createDb(env.DB);
const seedGroups = groupSeeder(db);
const [A, B, C] = ["userA00001", "userB00001", "userC00001"] as const;

const getSheetsClient = vi.fn<CacheContext["getSheetsClient"]>();
const pending: Promise<unknown>[] = [];
const ctx: CacheContext = {
  db,
  env: {},
  getSheetsClient,
  waitUntil: (promise) => void pending.push(promise),
};

const groupsOf = async (user: string) => [...(await getUserGroups(ctx, user))];

beforeEach(async () => {
  await dropSheetCache(db, "_Groups");
  pending.length = 0;
  getSheetsClient
    .mockReset()
    .mockRejectedValue(new Error("想定外のシート読み取り"));
});

describe("所属の解決", () => {
  it("users に含まれるグループをすべて返す", async () => {
    await seedGroups([
      { name: "editors", users: [A, B] },
      { name: "viewers", users: [A] },
      { name: "others", users: [B] },
    ]);

    expect(await groupsOf(A)).toEqual(["editors", "viewers"]);
    expect(await groupsOf(C)).toEqual([]);
  });

  it("子グループのメンバーは親に所属し、2 段先と逆向きには及ばない", async () => {
    await seedGroups([
      { name: "admins", users: [A], groups: [] },
      { name: "editors", users: [B], groups: ["admins"] },
      { name: "viewers", users: [C], groups: ["editors"] },
    ]);

    expect(await groupsOf(A)).toEqual(["admins", "editors"]);
    expect(await groupsOf(B)).toEqual(["editors", "viewers"]);
    expect(await groupsOf(C)).toEqual(["viewers"]);
  });

  it("存在しない子は無視し、循環や自己参照でも止まる", async () => {
    await seedGroups([
      { name: "a", users: [A], groups: ["b", "a", "missing"] },
      { name: "b", users: [B], groups: ["a"] },
    ]);

    expect(await groupsOf(A)).toEqual(["a", "b"]);
    expect(await groupsOf(C)).toEqual([]);
  });

  it("名前の無い行と、配列でない値は所属の根拠にしない", async () => {
    await seedGroups([
      { users: [A] },
      { name: "", users: [A] },
      { name: 1, users: [A] },
      { name: "text", users: `${A},${B}`, groups: "ok" },
      { name: "ok", users: [A, null, 1] },
    ]);

    expect(await groupsOf(A)).toEqual(["ok"]);
  });

  it("同じ名前の行が複数あれば、どの行のメンバーも所属する", async () => {
    await seedGroups([
      { name: "editors", users: [A] },
      { name: "editors", users: [B] },
    ]);

    expect(await groupsOf(A)).toEqual(["editors"]);
    expect(await groupsOf(B)).toEqual(["editors"]);
  });
});

describe("キャッシュ", () => {
  it("無ければシートから取り込む", async () => {
    const { client } = fakeClient({
      _Groups: sheet([
        ["objectId", "name", "users"],
        ["", '{"type":"string"}', '{"type":"array"}'],
        ["group00001", "editors", JSON.stringify([A])],
      ]),
    });
    getSheetsClient.mockReset().mockReturnValue(client);

    expect(await groupsOf(A)).toEqual(["editors"]);
  });

  it("_Groups シートが無ければ、所属なしとする", async () => {
    getSheetsClient.mockReset().mockReturnValue(fakeClient().client);

    expect(await groupsOf(A)).toEqual([]);
  });

  it("期限切れなら古い内容で解決し、再取得を始める", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // 取得時刻 0 は未取得の印なので、1 秒にする
    await seedGroups([{ name: "editors", users: [A] }], {
      now: new Date(1000),
    });

    expect(await groupsOf(A)).toEqual(["editors"]);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    vi.restoreAllMocks();
  });
});

describe("メモ化", () => {
  it("並行して呼んでも _Groups を 1 回だけ読む", async () => {
    await seedGroups([{ name: "editors", users: [A] }]);
    const batch = vi.spyOn(db, "batch");
    const resolve = createGroupResolver(ctx);

    await Promise.all([resolve(A), resolve(A), resolve(B)]);

    expect(batch).toHaveBeenCalledTimes(1);
    batch.mockRestore();
  });

  it("2 回目以降は D1 を読まない。別のリゾルバーとは共有しない", async () => {
    await seedGroups([{ name: "editors", users: [A] }]);
    const resolve = createGroupResolver(ctx);
    await resolve(A);
    await seedGroups([{ name: "viewers", users: [A, B] }]);

    expect([...(await resolve(A))]).toEqual(["editors"]);
    expect([...(await resolve(B))]).toEqual([]);
    expect(await groupsOf(A)).toEqual(["viewers"]);
  });

  it("失敗は伝え、保持せずに次の呼び出しで読み直す", async () => {
    const resolve = createGroupResolver(ctx);
    await expect(resolve(A)).rejects.toThrow("想定外のシート読み取り");
    await seedGroups([{ name: "editors", users: [A] }]);

    expect([...(await resolve(A))]).toEqual(["editors"]);
  });
});
