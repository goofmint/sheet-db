import { env } from "cloudflare:workers";
import { RESERVED_COLUMNS } from "@sheetdb/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FakeSheet,
  fakeClient,
  sheet,
} from "../../test/fake-sheets-client.ts";
import {
  dropSheetCache,
  getCachedSheet,
  getSheetRowsFromCache,
  ingestSheet,
} from "../cache/index.ts";
import { setConfig } from "../config/index.ts";
import { createDb } from "../db/index.ts";
import { configs, logs } from "../db/schema.ts";
import { isValidObjectId } from "../parse/index.ts";
import { SheetsApiError } from "../sheets/index.ts";
import type { CellValue } from "../sheets/values.ts";
import {
  getSheetWriter,
  prepareDefaultSheets,
  type RowWrite,
  setSheetWriterDependencies,
  type SheetWriterDependencies,
} from "./index.ts";
import { withLogContext } from "../log/index.ts";
import { logsOf } from "../../test/logs.ts";

const ALLOW = { allowAddColumn: true };
const DENY = { allowAddColumn: false };
const ID1 = "aaaaaaaaa1";
const ID2 = "aaaaaaaaa2";
const T0 = "2026-01-01T00:00:00.000Z";
const COLUMNS = [
  "objectId",
  "createdAt",
  "updatedAt",
  "email",
  "score",
  "tags",
];

/** 3 行目に ID1、5 行目に ID2 があり、4 行目は削除済みのシート。 */
const posts = (): FakeSheet =>
  sheet([
    [...COLUMNS],
    [
      "",
      "",
      "",
      '{"type":"string","unique":true}',
      '{"type":"number","max":10}',
      "",
    ],
    [ID1, T0, T0, "a@example.com", 1, '["x"]'],
    [],
    [ID2, T0, T0, "b@example.com", "??", ""],
  ]);

function setup(
  target = posts(),
  afterWrite?: SheetWriterDependencies["afterWrite"],
) {
  const fake = fakeClient({ Posts: target, Other: posts() });
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
    ...(afterWrite && { afterWrite }),
  });
  return { ...fake, posts: () => fake.cells("Posts") };
}

/** 書き込みを遅らせ、直列化しなければ読み書きが交錯する状態にする。 */
function delayWrites(
  client: ReturnType<typeof setup>["client"],
  log: string[],
) {
  const write = client.updateValues.getMockImplementation()!;
  client.updateValues.mockImplementation(async (range, values) => {
    log.push(`start ${range}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await write(range, values);
    log.push(`end ${range}`);
  });
}

beforeEach(async () => {
  await setConfig(createDb(env.DB), env, "spreadsheet_id", "test-spreadsheet");
});

afterEach(() => {
  setSheetWriterDependencies();
  vi.restoreAllMocks();
});

describe("createRow", () => {
  it("原子操作を、値の無いフィールドに適用して書く", async () => {
    const { posts } = setup();
    const writer = await getSheetWriter(env);

    const write = await writer.createRow(
      "Posts",
      {
        email: { __op: "Delete" },
        score: { __op: "Increment", amount: 2.5 },
        tags: { __op: "Add", objects: ["x", "x"] },
        labels: { __op: "AddUnique", objects: ["y", "y"] },
        missing: { __op: "Delete" },
      },
      ALLOW,
    );

    expect(write.values).toMatchObject({
      score: 2.5,
      tags: ["x", "x"],
      labels: ["y"],
    });
    expect(write.values).not.toHaveProperty("email");
    expect(write.columns).toEqual([...COLUMNS, "labels"]);
    expect(posts()[1]?.[6]).toBe('{"type":"array"}');
    expect(posts()[5]?.slice(3)).toEqual(["", 2.5, '["x","x"]', '["y"]']);
  });

  it("Increment は既定値に足さず、Delete には既定値を適用する", async () => {
    const target = posts();
    target.cells[1]![4] = '{"type":"number","default":5}';
    setup(target);
    const writer = await getSheetWriter(env);
    const create = async (score: unknown) =>
      (await writer.createRow("Posts", { score }, DENY)).values.score;

    expect(await create({ __op: "Increment", amount: 1 })).toBe(1);
    expect(await create({ __op: "Delete" })).toBe(5);
  });

  it.each([
    [105, { createdAt: { __op: "Delete" } }],
    [105, { objectId: { __op: "Increment", amount: 1 } }],
    [111, { email: { __op: "Increment", amount: 1 } }],
    [111, { score: { __op: "Add", objects: [1] } }],
    [119, { likes: { __op: "AddRelation", objects: [] } }],
    [142, { score: { __op: "Increment", amount: 11 } }],
  ])("不正な原子操作は %i で、何も書かない: %j", async (code, values) => {
    const { posts: cells } = setup();
    const writer = await getSheetWriter(env);
    await expect(
      writer.createRow("Posts", values, ALLOW),
    ).rejects.toMatchObject({ code });
    expect(cells()).toEqual(posts().cells);
  });

  it("最終行の次に書き、読み直したときと同じ形式の行を返す", async () => {
    const { posts, client } = setup();
    const writer = await getSheetWriter(env);

    const write = await writer.createRow(
      "Posts",
      { email: "c@example.com", objectId: "client0000", createdAt: T0 },
      DENY,
    );

    expect(isValidObjectId(write.objectId)).toBe(true);
    expect(write.objectId).not.toBe("client0000");
    expect(write.values.createdAt).not.toBe(T0);
    expect(write).toEqual({
      operation: "create",
      sheetName: "Posts",
      objectId: write.objectId,
      rowNumber: 6,
      rowCount: 6,
      columns: COLUMNS,
      values: {
        objectId: write.objectId,
        createdAt: write.values.createdAt,
        updatedAt: write.values.createdAt,
        email: "c@example.com",
      },
    });
    const { createdAt } = write.values as { createdAt: string };
    expect(posts()[5]).toEqual([
      write.objectId,
      createdAt,
      createdAt,
      "c@example.com",
      "",
      "",
    ]);
    // 1 操作 2 リクエストに収める
    expect(client.getSheetValues).toHaveBeenCalledTimes(1);
    expect(client.updateValues).toHaveBeenCalledTimes(1);
  });

  it("指定された objectId を使い、使用済みなら 142", async () => {
    const { posts } = setup();
    const writer = await getSheetWriter(env);
    const options = { ...DENY, objectId: "aaaaaaaaa3" };

    const { objectId } = await writer.createRow("Posts", {}, options);

    expect(objectId).toBe("aaaaaaaaa3");
    expect(posts()[5]?.[0]).toBe("aaaaaaaaa3");
    await expect(writer.createRow("Posts", {}, options)).rejects.toMatchObject({
      code: 142,
      message: "objectId must be unique.",
    });
  });

  it("同じシートへの同時の作成を直列化し、連続した行に書く", async () => {
    const { client, posts } = setup();
    const log: string[] = [];
    delayWrites(client, log);
    const writer = await getSheetWriter(env);

    const writes = await Promise.all([
      writer.createRow("Posts", { email: "1" }, DENY),
      writer.createRow("Posts", { email: "2" }, DENY),
    ]);

    expect(writes.map(({ rowNumber }) => rowNumber).sort()).toEqual([6, 7]);
    expect(log).toEqual([
      "start Posts!A6:F6",
      "end Posts!A6:F6",
      "start Posts!A7:F7",
      "end Posts!A7:F7",
    ]);
    expect(posts()).toHaveLength(7);
  });

  it("別のシートへの書き込みは待たせない", async () => {
    const { client } = setup();
    const write = client.updateValues.getMockImplementation()!;
    let started = 0;
    client.updateValues.mockImplementation(async (range, values) => {
      started += 1;
      // 両方の書き込みが始まるまで、どちらも終わらせない
      await vi.waitFor(() => expect(started).toBe(2));
      await write(range, values);
    });
    const writer = await getSheetWriter(env);

    await expect(
      Promise.all([
        writer.createRow("Posts", {}, DENY),
        writer.createRow("Other", {}, DENY),
      ]),
    ).resolves.toHaveLength(2);
  });

  it("同時に作成しても、unique の重複を 142 で拒否する", async () => {
    const { client, posts } = setup();
    delayWrites(client, []);
    const writer = await getSheetWriter(env);

    const results = await Promise.allSettled([
      writer.createRow("Posts", { email: "same" }, DENY),
      writer.createRow("Posts", { email: "same" }, DENY),
    ]);

    expect(results.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(results.find(({ status }) => status === "rejected")).toMatchObject({
      reason: {
        name: "ParseError",
        code: 142,
        message: "email must be unique.",
      },
    });
    expect(posts()).toHaveLength(6);
  });

  it("値の無い unique カラムは重複とみなさない", async () => {
    setup();
    const writer = await getSheetWriter(env);
    await writer.createRow("Posts", {}, DENY);
    await expect(writer.createRow("Posts", {}, DENY)).resolves.toMatchObject({
      rowNumber: 7,
    });
  });

  it("新しいフィールドのカラムを、行より先に追加する", async () => {
    const { posts } = setup();
    const writer = await getSheetWriter(env);

    const write = await writer.createRow("Posts", { views: 3 }, ALLOW);

    expect(write.columns).toEqual([...COLUMNS, "views"]);
    expect(posts()[0]?.[6]).toBe("views");
    expect(posts()[1]?.[6]).toBe('{"type":"number"}');
    expect(posts()[5]?.[6]).toBe(3);
  });

  it("無い予約カラムは、設定にかかわらず追加する", async () => {
    const { posts } = setup();
    const writer = await getSheetWriter(env);

    const write = await writer.createRow("Posts", { _public_read: true }, DENY);

    expect(write.columns).toEqual([...COLUMNS, "_public_read"]);
    expect(posts()[5]?.[6]).toBe(true);
  });

  it("新しいフィールドと無い予約カラムを、1 回の書き込みで追加する", async () => {
    const { client, posts } = setup();
    const writer = await getSheetWriter(env);
    const values = { views: 3, _public_read: true };

    await expect(writer.createRow("Posts", values, DENY)).rejects.toMatchObject(
      { code: 119 },
    );
    expect(client.updateValues).not.toHaveBeenCalled();
    client.getSheetValues.mockClear();

    const write = await writer.createRow("Posts", values, ALLOW);

    expect(write.columns).toEqual([...COLUMNS, "views", "_public_read"]);
    expect(posts()[5]?.slice(6)).toEqual([3, true]);
    // 行の読み込みと使用範囲の読み込み、見出しの書き込みと行の書き込み
    expect(client.getSheetValues).toHaveBeenCalledTimes(2);
    expect(client.updateValues).toHaveBeenCalledTimes(2);
  });

  it("見出しだけのシートでは 3 行目に書く", async () => {
    setup(sheet([[...RESERVED_COLUMNS]]));
    const writer = await getSheetWriter(env);
    await expect(writer.createRow("Posts", {}, DENY)).resolves.toMatchObject({
      rowNumber: 3,
    });
  });

  it.each([
    [119, { views: 1 }, DENY],
    [105, { _secret: 1 }, ALLOW],
    [111, { score: "1" }, ALLOW],
    [142, { score: 11, views: 1 }, ALLOW],
  ])("%i なら何も書かない", async (code, values, options) => {
    const { client } = setup();
    const writer = await getSheetWriter(env);
    await expect(
      writer.createRow("Posts", values, options),
    ).rejects.toMatchObject({ code });
    expect(client.updateValues).not.toHaveBeenCalled();
  });

  it("シートの作成が許可されていなければ 141", async () => {
    const { client } = setup();
    const writer = await getSheetWriter(env);

    await expect(writer.createRow("Fresh", {}, ALLOW)).rejects.toMatchObject({
      code: 141,
    });
    expect(client.addSheet).not.toHaveBeenCalled();
  });

  it.each([
    ["シートがあるのに読み込みが拒否された", "invalid_request", 1],
    ["読み込みが他の理由で失敗した", "server_error", 0],
  ] as const)("%s場合は、シートを作らない", async (_, reason, checks) => {
    const { client } = setup();
    vi.spyOn(console, "error").mockReturnValue();
    client.getSheetValues.mockRejectedValueOnce(new SheetsApiError(reason));
    const writer = await getSheetWriter(env);

    await expect(
      writer.createRow("Posts", {}, { ...ALLOW, allowCreateSheet: true }),
    ).rejects.toMatchObject({ code: 1 });
    expect(client.getSpreadsheetMeta).toHaveBeenCalledTimes(checks);
    expect(client.addSheet).not.toHaveBeenCalled();
  });

  it("グリッドの行が足りなければ広げて書き直す", async () => {
    const target = { ...posts(), rowCount: 5 };
    const { client } = setup(target);
    const writer = await getSheetWriter(env);

    await expect(writer.createRow("Posts", {}, DENY)).resolves.toMatchObject({
      rowNumber: 6,
    });
    expect(client.ensureGridSize).toHaveBeenCalledWith("Posts", {
      minRows: 1005,
    });
  });

  it("まとめて広げられなければ、必要な行だけ広げる", async () => {
    const { client } = setup({ ...posts(), rowCount: 5 });
    client.ensureGridSize.mockRejectedValueOnce(
      new SheetsApiError("invalid_request", 400),
    );
    const writer = await getSheetWriter(env);

    await expect(writer.createRow("Posts", {}, DENY)).resolves.toMatchObject({
      rowNumber: 6,
    });
    expect(client.ensureGridSize).toHaveBeenLastCalledWith("Posts", {
      minRows: 6,
    });
  });

  it("グリッドの拡張が他の理由で失敗したら、再試行しない", async () => {
    const { client } = setup({ ...posts(), rowCount: 5 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    client.ensureGridSize.mockRejectedValueOnce(
      new SheetsApiError("server_error", 500),
    );
    const writer = await getSheetWriter(env);

    await expect(writer.createRow("Posts", {}, DENY)).rejects.toMatchObject({
      code: 1,
    });
    expect(client.ensureGridSize).toHaveBeenCalledTimes(1);
  });

  it.each(["invalid_request", "server_error"] as const)(
    "行の不足によらない %s では広げず、後続の書き込みは続ける",
    async (reason) => {
      const { client } = setup();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      client.updateValues.mockRejectedValueOnce(new SheetsApiError(reason));
      const writer = await getSheetWriter(env);

      const [first, second] = await Promise.allSettled([
        writer.createRow("Posts", {}, DENY),
        writer.createRow("Posts", {}, DENY),
      ]);

      expect(first).toMatchObject({ status: "rejected", reason: { code: 1 } });
      expect(second).toMatchObject({
        status: "fulfilled",
        value: { rowNumber: 6 },
      });
      expect(client.ensureGridSize).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining("SheetsApiError"),
      );
    },
  );
});

describe("updateRow", () => {
  it("値が変わるセルだけを書き、更新後の行全体を返す", async () => {
    const { client, posts } = setup();
    const writer = await getSheetWriter(env);

    const write = await writer.updateRow(
      "Posts",
      ID1,
      { email: "a@example.com", score: 5 },
      DENY,
    );

    const { updatedAt } = write.values as { updatedAt: string };
    expect(client.batchUpdateValues.mock.calls).toEqual([
      [
        [
          { range: "Posts!C3", values: [[updatedAt]] },
          { range: "Posts!E3", values: [[5]] },
        ],
      ],
    ]);
    expect(updatedAt > T0).toBe(true);
    expect(write).toMatchObject({
      operation: "update",
      rowNumber: 3,
      rowCount: 5,
    });
    expect(write.values).toEqual({
      objectId: ID1,
      createdAt: T0,
      updatedAt,
      email: "a@example.com",
      score: 5,
      tags: ["x"],
    });
    expect(posts()[2]?.[4]).toBe(5);
  });

  it("同時の Increment をどちらも反映する", async () => {
    const { posts } = setup();
    const writer = await getSheetWriter(env);
    const increment = { score: { __op: "Increment", amount: 2 } };

    await Promise.all([
      writer.updateRow("Posts", ID1, increment, DENY),
      writer.updateRow("Posts", ID1, increment, DENY),
    ]);

    expect(posts()[2]?.[4]).toBe(5);
  });

  it("型の無いカラムでも、有限でない結果は max の違反より先に 111 にする", async () => {
    const target = posts();
    target.cells[1]![4] = '{"max":10}';
    target.cells[2]![4] = 1e308;
    setup(target);
    const writer = await getSheetWriter(env);
    const increment = (amount: number) =>
      writer.updateRow(
        "Posts",
        ID1,
        { score: { __op: "Increment", amount } },
        DENY,
      );

    await expect(increment(1e308)).rejects.toMatchObject({ code: 111 });
    await expect(increment(1)).rejects.toMatchObject({ code: 142 });
  });

  it("同時の配列の操作をどちらも反映する", async () => {
    const { posts } = setup();
    const writer = await getSheetWriter(env);
    const addUnique = (objects: string[]) =>
      writer.updateRow(
        "Posts",
        ID1,
        { tags: { __op: "AddUnique", objects } },
        DENY,
      );

    await Promise.all([addUnique(["x", "y"]), addUnique(["y", "z"])]);

    expect(posts()[2]?.[5]).toBe('["x","y","z"]');
  });

  it("値を消し、復号できないセルも空にする", async () => {
    const { posts } = setup();
    const writer = await getSheetWriter(env);

    const write = await writer.updateRow(
      "Posts",
      ID2,
      { email: null, score: { __op: "Delete" } },
      DENY,
    );

    expect(write.values).not.toHaveProperty("email");
    expect(posts()[4]?.slice(3, 5)).toEqual(["", ""]);
  });

  it("新しいフィールドのカラムを追加する", async () => {
    const { posts } = setup();
    const writer = await getSheetWriter(env);
    await writer.updateRow("Posts", ID1, { views: 1 }, ALLOW);
    expect(posts()[0]?.[6]).toBe("views");
    expect(posts()[2]?.[6]).toBe(1);
  });

  it("見出しの無い列のデータを、新しいカラムで上書きしない", async () => {
    const target = posts();
    target.cells[2]?.push("memo");
    const { client, posts: cells } = setup(target);
    const writer = await getSheetWriter(env);

    const updated = await writer.updateRow("Posts", ID1, { views: 1 }, ALLOW);
    // 行の読み込みと、追加位置を決める読み込み
    expect(client.getSheetValues).toHaveBeenCalledTimes(2);
    await writer.createRow("Posts", { views: 2 }, ALLOW);

    expect(updated.columns).toEqual([...COLUMNS, "", "views"]);
    expect(cells()[2]?.slice(6)).toEqual(["memo", 1]);
    expect(cells()[5]?.slice(6)).toEqual(["", 2]);
  });

  it("他の行と重複する unique の値を 142 で拒否する", async () => {
    const { client } = setup();
    const writer = await getSheetWriter(env);
    await expect(
      writer.updateRow("Posts", ID1, { email: "b@example.com" }, DENY),
    ).rejects.toMatchObject({ code: 142 });
    expect(client.batchUpdateValues).not.toHaveBeenCalled();
  });

  it("空文字で required のカラムを空にする操作を 142 で拒否する", async () => {
    const target = posts();
    target.cells[1]![3] = '{"type":"string","required":true}';
    const { client } = setup(target);
    const writer = await getSheetWriter(env);

    await expect(
      writer.updateRow("Posts", ID1, { email: "" }, DENY),
    ).rejects.toMatchObject({ code: 142, message: "email is required." });
    await expect(
      writer.createRow("Posts", { email: "" }, DENY),
    ).rejects.toMatchObject({ code: 142 });
    // 変更しないカラムは検証しない
    await expect(
      writer.updateRow("Posts", ID1, { score: 2 }, DENY),
    ).resolves.toMatchObject({ rowNumber: 3 });
    expect(client.updateValues).not.toHaveBeenCalled();
  });

  it("行が無ければ 101", async () => {
    setup();
    const writer = await getSheetWriter(env);
    await expect(
      writer.updateRow("Posts", "zzzzzzzzzz", {}, DENY),
    ).rejects.toMatchObject({ code: 101 });
  });
});

describe("シートを読めないときの更新と削除", () => {
  it.each([
    ["posts", 101],
    ["Missing", 101],
    ["Posts", 1],
  ])("%s は %i にする", async (name, code) => {
    const { client } = setup();
    vi.spyOn(console, "error").mockReturnValue();
    client.getSheetValues.mockRejectedValue(
      new SheetsApiError("invalid_request", 400),
    );
    const writer = await getSheetWriter(env);

    await expect(writer.updateRow(name, ID1, {}, DENY)).rejects.toMatchObject({
      code,
    });
    await expect(writer.deleteRow(name, ID1)).rejects.toMatchObject({ code });
  });
});

describe("updateRow の expected", () => {
  it("値が一致する行だけを更新し、違えば書かずに 101", async () => {
    const { client } = setup();
    const writer = await getSheetWriter(env);
    const update = (email: string) =>
      writer.updateRow(
        "Posts",
        ID1,
        { score: 5 },
        {
          ...DENY,
          expected: { email },
        },
      );

    await expect(update("other@example.com")).rejects.toMatchObject({
      code: 101,
    });
    expect(client.batchUpdateValues).not.toHaveBeenCalled();
    expect((await update("a@example.com")).values.score).toBe(5);
  });
});

describe("deleteRow", () => {
  it("行全体を空にし、他の行の番号を変えない。再度の削除は 101", async () => {
    const { client, posts } = setup();
    const writer = await getSheetWriter(env);

    await expect(writer.deleteRow("Posts", ID1)).resolves.toEqual({
      operation: "delete",
      sheetName: "Posts",
      objectId: ID1,
      rowNumber: 3,
      values: {},
      columns: COLUMNS,
      rowCount: 5,
    });

    expect(client.clearValues).toHaveBeenCalledWith("'Posts'!3:3");
    expect(posts()[2]?.every((cell: CellValue) => cell === "")).toBe(true);
    expect(posts()[4]?.[0]).toBe(ID2);
    await expect(writer.deleteRow("Posts", ID1)).rejects.toMatchObject({
      code: 101,
    });
  });
});

describe("afterWrite", () => {
  it("書き込みごとに、次の書き込みより前に呼ぶ", async () => {
    const log: string[] = [];
    const { client } = setup(posts(), async (_env, write: RowWrite) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      log.push(`cached ${write.rowNumber}`);
    });
    delayWrites(client, log);
    const writer = await getSheetWriter(env);

    await Promise.all([
      writer.createRow("Posts", {}, DENY),
      writer.createRow("Posts", {}, DENY),
    ]);

    expect(log).toEqual([
      "start Posts!A6:F6",
      "end Posts!A6:F6",
      "cached 6",
      "start Posts!A7:F7",
      "end Posts!A7:F7",
      "cached 7",
    ]);
  });

  it("既定では、作成・更新・削除した行をキャッシュに反映する", async () => {
    const { client } = setup();
    const db = createDb(env.DB);
    await ingestSheet(client, db, "Posts", {
      ttlSeconds: 1800,
      now: () => new Date(T0),
    });
    const writer = await getSheetWriter(env);

    const created = await writer.createRow("Posts", { score: 3 }, DENY);
    await writer.updateRow("Posts", ID1, { score: 2 }, DENY);
    await writer.deleteRow("Posts", ID2);

    const rows = await getSheetRowsFromCache(db, "Posts");
    expect(rows.map((r) => [r.objectId, r.rowNumber, r.data.score])).toEqual([
      [ID1, 3, 2],
      [created.objectId, 6, 3],
    ]);
    expect(rows[0]?.data).toMatchObject({ email: "a@example.com" });
    expect(await getCachedSheet(db, "Posts")).toMatchObject({ rowCount: 6 });
    await dropSheetCache(db, "Posts");
  });

  it("失敗しても書き込みは成功とし、内容を含めずログに残す", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    setup(posts(), () => Promise.reject(new Error("secret")));
    const writer = await getSheetWriter(env);

    await expect(writer.deleteRow("Posts", ID1)).resolves.toMatchObject({
      rowNumber: 3,
    });
    expect(logsOf(log)).toEqual([
      {
        level: "error",
        event: "cache_write_failed",
        sheetName: "Posts",
        errorName: "Error",
      },
    ]);
  });
});

it("内部エラーの原因を、呼び出し元の要求 ID を付けてログに残す", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { client } = setup();
  client.updateValues.mockRejectedValueOnce(
    new SheetsApiError("permission_denied", 403, "PERMISSION_DENIED"),
  );
  const writer = await getSheetWriter(env);

  await expect(
    withLogContext({ requestId: "req-1", level: "error" }, () =>
      writer.createRow("Posts", {}, DENY),
    ),
  ).rejects.toMatchObject({ code: 1 });

  expect(logsOf(log)).toEqual([
    {
      level: "error",
      event: "sheets_api_error",
      requestId: "req-1",
      sheetName: "Posts",
      errorName: "SheetsApiError",
      errorKind: "auth",
      errorCode: "permission_denied",
      status: 403,
      reason: "PERMISSION_DENIED",
      message: expect.any(String) as string,
    },
  ]);
  // 保存は応答を待たせないため、少し遅れる
  await vi.waitFor(async () => {
    const rows = await createDb(env.DB)
      .select()
      .from(logs)
      .where(eq(logs.requestId, "req-1"));
    expect(rows).toMatchObject([
      { event: "sheets_api_error", fields: { sheetName: "Posts" } },
    ]);
  });
});

describe("設定", () => {
  it("既定では D1 の設定と Secret からクライアントを作る", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const writer = await getSheetWriter(env);
    await expect(writer.deleteRow("Posts", ID1)).rejects.toMatchObject({
      code: 1,
    });
    // テスト環境には Google の Secret が無い
    expect(log).toHaveBeenCalledWith(expect.stringContaining("ConfigError"));
  });

  it("設定が変わっても、取得時のスプレッドシートに書く", async () => {
    const { client } = setup();
    const createClient = vi.fn(() => Promise.resolve(client));
    setSheetWriterDependencies({ createClient });
    const writer = await getSheetWriter(env);
    await setConfig(createDb(env.DB), env, "spreadsheet_id", "another");

    await writer.deleteRow("Posts", ID1);

    expect(createClient).toHaveBeenCalledWith(
      expect.anything(),
      "test-spreadsheet",
    );
  });

  it("spreadsheet_id が無ければ ConfigError", async () => {
    await createDb(env.DB).delete(configs);
    await expect(getSheetWriter(env)).rejects.toThrow("spreadsheet_id");
  });

  it("名前の無いインスタンスでは書き込まない", async () => {
    setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const stub = env.SHEET_WRITER.get(env.SHEET_WRITER.newUniqueId());
    await expect(stub.deleteRow("Posts", ID1)).resolves.toMatchObject({
      ok: false,
      error: { code: 1 },
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("ConfigError"));
  });
});

describe("prepareDefaultSheets", () => {
  it("同時に呼ばれても、カラムを重複させない", async () => {
    const fake = fakeClient();
    setSheetWriterDependencies({
      createClient: () => Promise.resolve(fake.client),
    });
    expect(
      await Promise.all([
        prepareDefaultSheets(env, "sheet-prepare"),
        prepareDefaultSheets(env, "sheet-prepare"),
      ]),
    ).toEqual([{ ok: true }, { ok: true }]);

    const columns = fake.cells("_Users")[0]!;
    expect(new Set(columns).size).toBe(columns.length);
    expect(fake.client.addSheet).toHaveBeenCalledTimes(3);
  });
});
