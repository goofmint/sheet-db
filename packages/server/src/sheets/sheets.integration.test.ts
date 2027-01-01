import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { suffixedSheetsClient } from "../../test/suffixed-sheets-client.ts";
import { clearRow, insertRow, updateRow } from "../do/rows.ts";
import { createGoogleTokenProvider } from "../google/index.ts";
import { generateObjectId } from "../parse/index.ts";
import { RESERVED_COLUMN_METADATA } from "../schema/index.ts";
import {
  createSheet,
  createSheetsClient,
  DEFAULT_SHEETS,
  ensureDefaultSheets,
  readHeader,
  readSheet,
  SheetsApiError,
} from "./index.ts";

/**
 * 実際の Google スプレッドシートに対するテスト。環境変数 `TEST_SPREADSHEET_ID` と
 * `TEST_GOOGLE_*`（設計 §9）を指定したときだけ実行する。
 */
const target = env.SHEETS_TEST;
const TIMEOUT_MS = 120_000;

/** テストの登録時に評価されるのを避けるため、実行時に作る。 */
function connect() {
  if (!target) throw new Error("TEST_SPREADSHEET_ID などが指定されていません");
  const { spreadsheetId, ...credentials } = target;
  const tokenProvider = createGoogleTokenProvider(credentials);
  const client = createSheetsClient({ spreadsheetId, tokenProvider });

  /** 名前が `suffix` で終わるシートをすべて削除する。製品には無い操作なので API を直接呼ぶ。 */
  async function deleteSheets(suffix: string) {
    const { sheets } = await client.getSpreadsheetMeta();
    const requests = sheets
      .filter(({ title }) => title.endsWith(suffix))
      .map(({ sheetId }) => ({ deleteSheet: { sheetId } }));
    if (requests.length === 0) return;
    const { ok, status } = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await tokenProvider.getAccessToken()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ requests }),
      },
    );
    if (!ok) {
      throw new Error(`テスト用のシートを削除できません (${String(status)})`);
    }
  }
  return { client, deleteSheets };
}

describe.skipIf(!target)(
  "Google スプレッドシートとの結合",
  { timeout: TIMEOUT_MS },
  () => {
    // 同時に実行しても衝突せず、残っていても見分けられる名前にする
    const suffix = `_it_${generateObjectId()}`;
    const sheetName = `Post${suffix}`;
    const columns = {
      title: { type: "string", required: true },
      score: { type: "number", min: 0 },
      tags: { type: "array" },
    } as const;
    let client: ReturnType<typeof connect>["client"];

    beforeAll(async () => {
      ({ client } = connect());
      await createSheet(client, sheetName, columns, { allowCreate: true });
    }, TIMEOUT_MS);

    afterAll(() => connect().deleteSheets(suffix), TIMEOUT_MS);

    it("1 行目のカラム名と 2 行目のメタデータを読む", async () => {
      const metadata = { ...RESERVED_COLUMN_METADATA, ...columns };
      expect(await readHeader(client, sheetName)).toEqual({
        sheetName,
        columns: Object.keys(metadata),
        metadata,
      });
    });

    it("行の追加・更新・削除がシートに反映され、行番号は変わらない", async () => {
      const options = { allowAddColumn: false };
      const first = await insertRow(
        client,
        sheetName,
        {
          title: "=1+1",
          score: 1.5,
          tags: ["a", "日本語"],
          _public_read: true,
        },
        options,
      );
      const second = await insertRow(
        client,
        sheetName,
        { title: "二つ目", score: 0 },
        options,
      );
      expect([first.rowNumber, second.rowNumber]).toEqual([3, 4]);
      const inserted = await readSheet(client, sheetName);
      expect(inserted.skipped).toEqual([]);
      expect(inserted.rows).toEqual(
        [first, second].map(({ rowNumber, objectId, values }) => ({
          rowNumber,
          objectId,
          values,
          errors: [],
        })),
      );
      expect(inserted.rows[0]?.values).toMatchObject({
        title: "=1+1",
        score: 1.5,
        tags: ["a", "日本語"],
        _public_read: true,
      });

      const updated = await updateRow(
        client,
        sheetName,
        second.objectId,
        { title: "更新後" },
        options,
      );
      expect(updated.rowNumber).toBe(4);
      expect((await readSheet(client, sheetName)).rows[1]?.values).toEqual({
        ...second.values,
        title: "更新後",
        updatedAt: updated.values.updatedAt,
      });

      await clearRow(client, sheetName, first.objectId);
      const cleared = await readSheet(client, sheetName);
      expect(cleared.rows.map(({ rowNumber }) => rowNumber)).toEqual([4]);
      expect(cleared.skipped).toEqual([]);
      // 空欄行は再利用せず、最終行の次に追加する
      const third = await insertRow(
        client,
        sheetName,
        { title: "三つ目" },
        options,
      );
      expect(third.rowNumber).toBe(5);
    });

    it("既定シートを作り、既存のシートには不足カラムだけを追加する", async () => {
      const suffixed = suffixedSheetsClient(client, suffix);
      const existing = [
        ["username", "nickname"],
        [JSON.stringify(DEFAULT_SHEETS._Users.username), '{"type":"string"}'],
        ["alice", "アリス"],
      ];
      await suffixed.addSheet("_Users", { rows: 10, cols: 2 });
      await suffixed.updateValues("_Users!A1:B3", existing);

      const [users, ...others] = await ensureDefaultSheets(suffixed);

      const required = Object.keys({
        ...RESERVED_COLUMN_METADATA,
        ...DEFAULT_SHEETS._Users,
      });
      expect(users).toEqual({
        sheetName: "_Users",
        created: false,
        addedColumns: required.filter((name) => name !== "username"),
      });
      expect(
        others.map(({ sheetName, created }) => [sheetName, created]),
      ).toEqual([
        ["_Groups", true],
        ["_Files", true],
      ]);
      const grid = await suffixed.getSheetValues("_Users");
      expect(grid.map((row) => row.slice(0, 2))).toEqual(existing);
      const { columns: names } = await readHeader(suffixed, "_Users");
      expect(names).toEqual([
        "username",
        "nickname",
        ...(users?.addedColumns ?? []),
      ]);

      const again = await ensureDefaultSheets(suffixed);
      expect(again.flatMap(({ addedColumns }) => addedColumns)).toEqual([]);
    });

    it("表記だけが違う名前の扱いを記録する", async () => {
      const variant = sheetName.toLowerCase();
      const settle = async (run: () => Promise<unknown>) => {
        try {
          return { ok: await run() };
        } catch (error) {
          return {
            failed: String(error),
            ...(error instanceof SheetsApiError && {
              reason: error.reason,
              status: error.status,
              googleReason: error.googleReason,
            }),
          };
        }
      };
      const results = {
        add: await settle(() => client.addSheet(variant)),
        read: await settle(() => client.getSheetValues(variant)),
        header: await settle(() => client.getValues(`'${variant}'!1:1`)),
        write: await settle(() =>
          client.updateValues(`'${variant}'!A900`, [["probe"]]),
        ),
        after: await settle(() => client.getValues(`'${sheetName}'!A900`)),
        clear: await settle(() => client.clearValues(`'${variant}'!900:900`)),
        titles: (await client.getSpreadsheetMeta()).sheets
          .map(({ title }) => title)
          .filter((t) => t.toLowerCase() === variant),
      };
      console.log(`PROBE ${JSON.stringify(results)}`);
    });
  },
);
