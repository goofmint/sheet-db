import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import Parse from "parse/node";
import { vi } from "vitest";
import { createApp } from "../src/app.ts";
import { setConfig } from "../src/config/index.ts";
import { createDb } from "../src/db/index.ts";
import {
  cacheRows,
  cacheSheets,
  configs,
  emailTokens,
  sessions,
} from "../src/db/schema.ts";
import { setSheetWriterDependencies } from "../src/do/index.ts";
import type { Bindings } from "../src/env.ts";
import { setFileStorageFactory } from "../src/files/index.ts";
import { ensureDefaultSheets } from "../src/sheets/index.ts";
import { SheetsApiError } from "../src/sheets/errors.ts";
import { MemoryStorageProvider } from "../src/storage/index.ts";
import { fakeClient } from "./fake-sheets-client.ts";

const SERVER_ORIGIN = "https://sheetdb.test";

const APP_ID = crypto.randomUUID();
const MASTER_KEY = crypto.randomUUID();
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

/** キャッシュの取り込みが使う読み取り API だけに、メモリ上のシートから応える。 */
async function respondAsSheetsApi(
  { client }: ReturnType<typeof fakeClient>,
  { pathname }: URL,
): Promise<Response> {
  const range = /\/values\/(.+)$/.exec(pathname)?.[1];
  if (range === undefined) {
    const { timeZone, sheets } = await client.getSpreadsheetMeta();
    return Response.json({
      properties: { timeZone },
      sheets: sheets.map(({ sheetId, title, rowCount, columnCount }) => ({
        properties: {
          sheetId,
          title,
          gridProperties: { rowCount, columnCount },
        },
      })),
    });
  }
  try {
    // 実際の API と同じく、大文字小文字を区別せずに読み、範囲には正式なシート名を返す
    const name = decodeURIComponent(range).replaceAll("'", "");
    const { sheets } = await client.getSpreadsheetMeta();
    const title =
      sheets.find((s) => s.title.toLowerCase() === name.toLowerCase())?.title ??
      name;
    return Response.json({
      range: `'${title}'!A1:Z1000`,
      values: await client.getSheetValues(title),
    });
  } catch (error) {
    if (!(error instanceof SheetsApiError)) throw error;
    return Response.json({ error: {} }, { status: error.status ?? 500 });
  }
}

/**
 * 空のスプレッドシートとストレージでアプリを用意し、Parse JavaScript SDK をつなぐ。
 * SDK は変更せず、SDK が使う `fetch` の宛先に応じて、アプリか Google API の代役に渡す。
 * 用意していない宛先への通信は失敗させる。
 */
export async function startParseSdk() {
  const db = createDb(testEnv.DB);
  for (const table of [
    cacheRows,
    cacheSheets,
    configs,
    sessions,
    emailTokens,
  ]) {
    await db.delete(table);
  }
  await setConfig(db, env, "spreadsheet_id", "parse-sdk-e2e");
  await setConfig(db, env, "google_refresh_token", crypto.randomUUID());

  const fake = fakeClient();
  await ensureDefaultSheets(fake.client);
  const storage = new MemoryStorageProvider();
  setFileStorageFactory(() => storage);
  setSheetWriterDependencies({
    createClient: () => Promise.resolve(fake.client),
  });

  const app = createApp();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === SERVER_ORIGIN) {
      const ctx = createExecutionContext();
      const response = await app.fetch(request, env, ctx);
      await waitOnExecutionContext(ctx);
      return response;
    }
    if (url.hostname === "oauth2.googleapis.com") {
      return Response.json({ access_token: "dummy", expires_in: 3600 });
    }
    if (url.hostname === "sheets.googleapis.com" && request.method === "GET") {
      return respondAsSheetsApi(fake, url);
    }
    throw new Error(`想定外の通信: ${request.method} ${url.origin}`);
  });

  Parse.initialize(APP_ID, undefined, MASTER_KEY);
  Parse.serverURL = `${SERVER_ORIGIN}/parse`;
  // Node.js 用の SDK でも、ブラウザーと同じくログイン中のユーザーを保持させる
  Parse.User.enableUnsafeCurrentUser();
  // 取得した値の確認に、同じ ID の別のオブジェクトが持つ値が混ざらないようにする
  Parse.Object.disableSingleInstance();

  return { sheetCells: fake.cells, storage };
}

/** SDK のログイン状態と、差し替えた依存を元に戻す。 */
export function stopParseSdk(): void {
  // ログアウト用の API を呼ばずに、SDK が保持するユーザーだけを消す
  Parse.User._clearCache();
  Parse.Storage._clear();
  setFileStorageFactory();
  setSheetWriterDependencies();
  vi.restoreAllMocks();
}
