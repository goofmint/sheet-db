import { env as testEnv } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal } from "../acl/index.ts";
import {
  type CacheContext,
  CacheStoreError,
  replaceSheetCache,
} from "../cache/index.ts";
import { createDb } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { invalidClassName } from "../errors/index.ts";
import { SheetsApiError } from "../sheets/index.ts";
import {
  includePointers,
  MAX_INCLUDE_CHARS,
  MAX_INCLUDE_SHEETS,
} from "./include.ts";

const db = createDb(testEnv.DB);
const TIME = "2026-12-28T00:00:00.000Z";
const anonymous: Principal = { isMaster: false, groups: new Set() };
const master: Principal = { isMaster: true, groups: new Set() };
const as = (userObjectId: string): Principal => ({
  ...anonymous,
  userObjectId,
});
const pointer = (className: string, objectId: string) => ({
  __type: "Pointer",
  className,
  objectId,
});

type Rows = Record<string, Record<string, unknown>>;

async function seed(sheetName: string, rows: Rows) {
  const entries = Object.entries(rows);
  await replaceSheetCache(
    db,
    {
      sheetName,
      columns: [],
      metadata: {},
      rows: entries.map(([objectId, values], i) => ({
        rowNumber: i + 3,
        objectId,
        values: {
          objectId,
          createdAt: TIME,
          updatedAt: TIME,
          _public_read: true,
          ...values,
        },
        errors: [],
      })),
      skipped: [],
      rowCount: entries.length + 2,
    },
    { ttlSeconds: 1800 },
  );
}

const getSheetsClient = vi.fn<CacheContext["getSheetsClient"]>();
const cacheCtx: CacheContext = {
  db,
  env: testEnv,
  getSheetsClient,
  waitUntil: () => undefined,
};

function sheetNameOf(className: string): string {
  if (className === "_User") return "_Users";
  if (className.startsWith("_")) throw invalidClassName();
  return className;
}

async function include(
  object: Record<string, unknown>,
  paths: string[],
  principal = anonymous,
) {
  await includePointers([object], paths, { cacheCtx, principal, sheetNameOf });
  return object;
}

beforeEach(async () => {
  await db.delete(schema.cacheRows);
  await db.delete(schema.cacheSheets);
  getSheetsClient.mockReset().mockRejectedValue(new Error("unexpected"));
  await seed("Author", {
    ann: {
      name: "Ann",
      company: pointer("Company", "acme"),
      friend: pointer("Author", "ben"),
      _secret: "hidden",
    },
    ben: {
      name: "Ben",
      company: pointer("Company", "acme"),
      friend: pointer("Author", "ann"),
    },
    private: { name: "P", _public_read: false, _users_read: ["alice"] },
  });
  await seed("Company", {
    acme: { name: "Acme", country: pointer("Country", "jp") },
  });
  await seed("Country", { jp: { name: "Japan" } });
  await seed("_Users", {
    alice: {
      username: "alice",
      _password_hash: "hash",
      authData: { auth0: { id: "sub" } },
    },
  });
});

describe("展開", () => {
  it("参照先を Object 形式に置き換え、指定していない Pointer は残す", async () => {
    const other = pointer("Author", "ben");

    expect(
      await include({ author: pointer("Author", "ann"), other }, ["author"]),
    ).toEqual({
      author: {
        __type: "Object",
        className: "Author",
        objectId: "ann",
        createdAt: TIME,
        updatedAt: TIME,
        name: "Ann",
        company: pointer("Company", "acme"),
        friend: pointer("Author", "ben"),
        ACL: { "*": { read: true } },
      },
      other,
    });
  });

  it("ネストしたパスは途中の Pointer も展開する", async () => {
    expect(
      await include({ author: pointer("Author", "ann") }, [
        "author.company.country",
      ]),
    ).toMatchObject({
      author: {
        name: "Ann",
        company: {
          __type: "Object",
          name: "Acme",
          country: { __type: "Object", name: "Japan" },
        },
        friend: pointer("Author", "ben"),
      },
    });
  });

  it("配列の Pointer を、順序と他の要素を保って展開する", async () => {
    const authors = [
      pointer("Author", "ben"),
      "text",
      pointer("Author", "missing"),
      pointer("Author", "ann"),
    ];

    const result = await include({ authors }, ["authors.company"]);

    expect(result.authors).toMatchObject([
      { name: "Ben", company: { name: "Acme" } },
      "text",
      pointer("Author", "missing"),
      { name: "Ann", company: { name: "Acme" } },
    ]);
    // 元の配列は書き換えない
    expect(authors[0]).toEqual(pointer("Author", "ben"));
  });

  it("同じ参照先でも、パスごとに指定したフィールドだけを展開する", async () => {
    const result = await include(
      { a: pointer("Author", "ann"), b: pointer("Author", "ann") },
      ["a.company", "b"],
    );

    expect(result).toMatchObject({
      a: { company: { __type: "Object" } },
      b: { company: { __type: "Pointer" } },
    });
  });

  it("循環する参照は、指定した段数で止まる", async () => {
    expect(
      await include({ author: pointer("Author", "ann") }, [
        "author.friend.friend",
      ]),
    ).toMatchObject({
      author: {
        name: "Ann",
        friend: {
          name: "Ben",
          friend: { name: "Ann", friend: pointer("Author", "ben") },
        },
      },
    });
  });

  it("1 文の上限を超える数の参照を、複数のオブジェクトから展開する", async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `item${String(i)}`);
    await seed("Item", Object.fromEntries(ids.map((id) => [id, { id }])));
    const objects = ids.map((id) => ({ item: pointer("Item", id) }));

    await includePointers(objects, ["item"], {
      cacheCtx,
      principal: anonymous,
      sheetNameOf,
    });

    expect(objects).toMatchObject(ids.map((id) => ({ item: { id } })));
  });
});

describe("展開しない値", () => {
  it("存在しないフィールドと Pointer 以外の値は無視する", async () => {
    const object = {
      text: "a",
      none: null,
      list: [1, { a: 1 }],
      nested: { author: pointer("Author", "ann") },
      broken: { __type: "Pointer", className: "Author" },
    };

    expect(
      await include({ ...object }, [
        "text",
        "none.a",
        "list",
        "nested.author",
        "broken",
        "missing",
        "toString",
        "__proto__",
      ]),
    ).toEqual(object);
  });

  it("使えないクラス名への参照は Pointer のまま残す", async () => {
    const object = { a: pointer("_Users", "alice") };

    expect(await include({ ...object }, ["a"])).toEqual(object);
  });

  it("存在しないシートへの参照は Pointer のまま残す", async () => {
    getSheetsClient.mockResolvedValue({
      getSheetValues: () =>
        Promise.reject(new SheetsApiError("invalid_request", 400)),
      getSpreadsheetMeta: () =>
        Promise.resolve({ timeZone: "Etc/UTC", sheets: [] }),
    });
    const object = { a: pointer("Nowhere", "x") };

    expect(await include({ ...object }, ["a"])).toEqual(object);
  });
});

describe("シートの種類の上限", () => {
  it("段をまたいで数え、超えたシートは読まずに Pointer のまま残す", async () => {
    const names = Array.from(
      { length: MAX_INCLUDE_SHEETS - 1 },
      (_, i) => `Sheet${String(i)}`,
    );
    for (const name of names) await seed(name, { x: { name } });
    const refs = names.map((name) => pointer(name, "x"));

    // Author と合わせて上限に達するため、2 段目の Company は読まない
    const result = await include(
      {
        items: [
          pointer("Author", "ann"),
          ...refs,
          pointer("Uncached", "x"),
          pointer("Author", "ben"),
        ],
      },
      ["items.company", "items.friend"],
    );

    expect(result.items).toMatchObject([
      {
        name: "Ann",
        company: pointer("Company", "acme"),
        // 読み込み済みのシートは、上限に達した後も使える
        friend: { __type: "Object", name: "Ben" },
      },
      ...names.map((name) => ({ __type: "Object", name })),
      pointer("Uncached", "x"),
      { name: "Ben" },
    ]);
    expect(getSheetsClient).not.toHaveBeenCalled();
  });
});

describe("応答の大きさの上限", () => {
  const sizeOf = (value: unknown) => JSON.stringify(value).length;

  it("未展開の Pointer 配列も数え、超えた分は Pointer のまま残す", async () => {
    const self = pointer("Loop", "x");
    const count = 700;
    await seed("Loop", { x: { items: Array(count).fill(self) } });

    const result = await include({ root: self }, ["root.items.items"]);

    const { items } = result.root as { items: { __type: string }[] };
    const expanded = items.filter(({ __type }) => __type === "Object").length;
    expect(expanded).toBeGreaterThan(0);
    expect(expanded).toBeLessThan(count);
    expect(items.slice(expanded)).toEqual(Array(count - expanded).fill(self));
    expect(sizeOf(result)).toBeLessThan(MAX_INCLUDE_CHARS);
  });

  it("残りに収まらない参照先があっても、収まるものは展開する", async () => {
    const text = "a".repeat(MAX_INCLUDE_CHARS / 20);
    const ids = Array.from({ length: 20 }, (_, i) => `big${String(i)}`);
    await seed("Big", Object.fromEntries(ids.map((id) => [id, { text }])));

    const result = await include(
      {
        items: [
          ...ids.map((id) => pointer("Big", id)),
          pointer("Country", "jp"),
        ],
      },
      ["items"],
    );

    const items = result.items as { __type: string }[];
    expect(items.map(({ __type }) => __type)).toEqual([
      ...Array<string>(19).fill("Object"),
      "Pointer",
      "Object",
    ]);
  });
});

describe("読み取る量の上限", () => {
  // 1 行で上限の 1/10 近くになる大きさ
  const text = "a".repeat(MAX_INCLUDE_CHARS / 10 - 1000);
  const ids = Array.from({ length: 30 }, (_, i) => `row${String(i)}`);
  const items = ids.map((id) => pointer("Wide", id));

  /** 展開しながら、1 回の検索で D1 から読む `Wide` の行数を記録する。 */
  async function run() {
    const reads: number[] = [];
    const logged = drizzle(testEnv.DB, {
      schema,
      logger: {
        logQuery: (query, params) => {
          if (!query.includes('"public_read"')) return;
          reads.push(ids.filter((id) => params.includes(id)).length);
        },
      },
    });
    const result: Record<string, unknown> = { items };
    await includePointers([result], ["items"], {
      cacheCtx: { ...cacheCtx, db: logged },
      principal: anonymous,
      sheetNameOf,
    });
    const types = (result.items as { __type: string }[]).map((i) => i.__type);
    return { reads, expanded: types.filter((t) => t === "Object").length };
  }

  it("収まらない行は読まない", async () => {
    await seed("Wide", Object.fromEntries(ids.map((id) => [id, { text }])));

    expect(await run()).toEqual({ reads: [10], expanded: 10 });
  });

  it("読み取れない行は上限に数えず、分けて読み進める", async () => {
    await seed(
      "Wide",
      Object.fromEntries(
        ids.map((id, i) => [id, { text, _public_read: i >= 20 }]),
      ),
    );

    expect(await run()).toEqual({ reads: [10, 10, 10], expanded: 10 });
  });
});

describe("応答の大きさの境界", () => {
  it.each([
    [0, "Object"],
    [1, "Pointer"],
  ])(
    "__type と className も含めて数える（超過 %i 文字）",
    async (over, type) => {
      const expand = async (id: string) => {
        const { item } = await include({ item: pointer("Edge", id) }, ["item"]);
        return item as { __type: string };
      };
      // D1 の 1 行の上限があるため、10 行で上限ちょうどの大きさにする
      const ids = Array.from({ length: 10 }, (_, i) => `edge${String(i)}`);
      const seedText = (text: (index: number) => string) =>
        seed(
          "Edge",
          Object.fromEntries(ids.map((id, i) => [id, { text: text(i) }])),
        );
      await seedText(() => "a");
      const base = JSON.stringify(await expand("edge0")).length - 1;
      const length = MAX_INCLUDE_CHARS / ids.length - base;
      await seedText((i) => "a".repeat(i === 9 ? length + over : length));

      const { items } = await include(
        { items: ids.map((id) => pointer("Edge", id)) },
        ["items"],
      );

      const types = (items as { __type: string }[]).map(({ __type }) => __type);
      expect(types).toEqual([...Array<string>(9).fill("Object"), type]);
    },
  );
});

describe("権限", () => {
  it("読み取れない行は Pointer のまま残す", async () => {
    const object = { author: pointer("Author", "private") };

    expect(await include({ ...object }, ["author"])).toEqual(object);
    expect(await include({ ...object }, ["author"], as("bob"))).toEqual(object);
    for (const principal of [as("alice"), master]) {
      expect(await include({ ...object }, ["author"], principal)).toMatchObject(
        { author: { __type: "Object", name: "P" } },
      );
    }
  });

  it("_User の authData は本人とマスターキーにだけ返す", async () => {
    const expand = async (principal: Principal) =>
      (await include({ user: pointer("_User", "alice") }, ["user"], principal))
        .user;

    for (const principal of [anonymous, as("bob")]) {
      const user = await expand(principal);
      expect(user).toMatchObject({ className: "_User", username: "alice" });
      expect(user).not.toHaveProperty("authData");
    }
    for (const principal of [as("alice"), master]) {
      const user = await expand(principal);
      expect(user).toHaveProperty("authData");
      expect(user).not.toHaveProperty("_password_hash");
    }
  });
});

describe("エラー", () => {
  it.each(["a.b.c.d", "a..b", ".a", "a."])(
    "不正なパス %s は、対象が無くても 102",
    async (path) => {
      await expect(
        includePointers([], [path], {
          cacheCtx,
          principal: anonymous,
          sheetNameOf,
        }),
      ).rejects.toMatchObject({ code: 102 });
    },
  );

  it("参照先を読めない障害は握りつぶさない", async () => {
    await expect(
      include({ a: pointer("Uncached", "x") }, ["a"]),
    ).rejects.toThrow("unexpected");
  });

  it("クラス名の検証以外のエラーはそのまま投げる", async () => {
    await expect(
      includePointers([{ a: pointer("Author", "ann") }], ["a"], {
        cacheCtx,
        principal: anonymous,
        sheetNameOf: () => {
          throw new CacheStoreError();
        },
      }),
    ).rejects.toThrow(CacheStoreError);
  });
});
