import { z } from "zod";
import { googleReasonSchema, isQuotaReason } from "../google/error-kind.ts";
import type { GoogleTokenProvider } from "../google/index.ts";
import { assertInteger, quoteSheetName, sheetNameOfRange } from "./a1.ts";
import { SheetsApiError } from "./errors.ts";
import type { CellValue } from "./values.ts";

const API_ROOT = "https://sheets.googleapis.com/v4/spreadsheets";
const REQUEST_TIMEOUT_MS = 30_000;
/** 再試行の基準間隔（設計 §5.4 の最大 3 回）。実際にはジッターを加える。 */
const RETRY_DELAYS_MS = [500, 1000, 2000];
/** `batchGetValues` が 1 リクエストで読む範囲の数。シート名が最長でも URL を 8 KB 未満に保つ。 */
const BATCH_GET_RANGES = 40;

const reasonsSchema = z
  .array(z.object({ reason: googleReasonSchema }))
  .optional()
  .catch(undefined);
const errorSchema = z.object({
  error: z.object({
    status: googleReasonSchema,
    errors: reasonsSchema,
    details: reasonsSchema,
  }),
});

const valueRangeSchema = z.object({
  /** 実際に読んだ範囲。シート名は、要求した表記ではなくシートの正式な表記になる。 */
  range: z.string().optional(),
  values: z
    .array(z.array(z.union([z.string(), z.number(), z.boolean()])))
    .default([]),
});
const batchValuesSchema = z.object({ valueRanges: z.array(valueRangeSchema) });
const sheetSchema = z
  .object({
    properties: z.object({
      sheetId: z.number().int(),
      title: z.string(),
      // グラフだけのシートには無い
      gridProperties: z
        .object({
          rowCount: z.number().int().default(0),
          columnCount: z.number().int().default(0),
        })
        .default({ rowCount: 0, columnCount: 0 }),
    }),
  })
  .transform(({ properties: { gridProperties, ...rest } }) => ({
    ...rest,
    ...gridProperties,
  }));
const metaSchema = z
  .object({
    properties: z.object({ timeZone: z.string() }),
    sheets: z.array(sheetSchema),
  })
  .transform(({ properties, sheets }) => ({
    timeZone: properties.timeZone,
    sheets,
  }));
const addSheetSchema = z.object({
  replies: z.tuple([z.object({ addSheet: sheetSchema })]),
});

const updatedSheetsSchema = z.object({
  updatedSpreadsheet: z.object({ sheets: z.array(sheetSchema) }),
});

/** シート（タブ）の情報。 */
export type SheetProperties = z.output<typeof sheetSchema>;
/** スプレッドシート全体の情報。 */
export type SpreadsheetMeta = z.output<typeof metaSchema>;

export interface ValueRange {
  /** A1 表記の範囲。`cellRef` / `rangeRef` で組み立てる。 */
  range: string;
  /** 行ごとの値。空にするセルは `""`。 */
  values: CellValue[][];
}

export interface SheetsClientOptions {
  spreadsheetId: string;
  tokenProvider: GoogleTokenProvider;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** ジッター用の乱数（0 以上 1 未満） */
  random?: () => number;
}

/**
 * 失敗時は SheetsApiError。アクセストークンを取得できなければ GoogleAuthError。
 * 行数・列数の指定が不正なら、何も送らずに RangeError。
 */
export interface SheetsClient {
  /** 範囲の値を行ごとに返す。末尾の空セルと空行は省かれる。 */
  getValues(range: string): Promise<CellValue[][]>;
  /**
   * 複数の範囲の値を、指定した順に返す。範囲ごとの内容は `getValues` と同じ。
   * URL が長くなりすぎないよう、範囲が多ければ複数のリクエストに分ける。
   */
  batchGetValues(ranges: string[]): Promise<CellValue[][][]>;
  /**
   * シート全体の値を返す。`formulas` を指定すると、数式のセルは計算結果ではなく数式を返す。
   * 大文字小文字だけが違うシートは読まず、シートが無いときと同じ `invalid_request` にする。
   * 範囲で指定する他の操作は、Google の仕様どおり大文字小文字を区別しない。
   */
  getSheetValues(
    sheetName: string,
    options?: { formulas?: boolean },
  ): Promise<CellValue[][]>;
  updateValues(range: string, values: CellValue[][]): Promise<void>;
  /** 複数の範囲を 1 リクエストで書く。空配列なら何もしない。 */
  batchUpdateValues(data: ValueRange[]): Promise<void>;
  /** 値だけを消す。行や列は残る。 */
  clearValues(range: string): Promise<void>;
  getSpreadsheetMeta(): Promise<SpreadsheetMeta>;
  addSheet(
    title: string,
    size?: { rows: number; cols: number },
  ): Promise<SheetProperties>;
  /** グリッドの右端に空の列を足す。 */
  appendColumns(sheetName: string, count: number): Promise<void>;
  /** グリッドが足りなければ広げる。縮めることはない。広げた後のシート情報を返す。 */
  ensureGridSize(
    sheetName: string,
    size: { minRows?: number; minCols?: number },
  ): Promise<SheetProperties>;
}

interface ApiRequest {
  method: "GET" | "POST" | "PUT";
  /** スプレッドシート ID に続くパス */
  path: string;
  /** 同じ名前を繰り返すときは、組の配列で渡す。 */
  query?: Record<string, string> | [string, string][];
  body?: unknown;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toError(status: number, body: unknown): SheetsApiError {
  const error = errorSchema.safeParse(body).data?.error;
  const codes = [
    ...(error?.details ?? []).map(({ reason }) => reason),
    ...(error?.errors ?? []).map(({ reason }) => reason),
    error?.status,
  ].filter((code) => code !== undefined);
  const quotaCode = codes.find(isQuotaReason);

  if (status === 429 || (status === 403 && quotaCode !== undefined)) {
    return new SheetsApiError("rate_limited", status, quotaCode ?? codes[0]);
  }
  const reason =
    status >= 500
      ? "server_error"
      : status === 401
        ? "unauthorized"
        : status === 403
          ? "permission_denied"
          : status === 404
            ? "not_found"
            : "invalid_request";
  return new SheetsApiError(reason, status, codes[0]);
}

function isRetryable({ reason }: SheetsApiError): boolean {
  return (
    reason === "rate_limited" ||
    reason === "server_error" ||
    reason === "network_error"
  );
}

function appendDimension(
  sheetId: number,
  dimension: "ROWS" | "COLUMNS",
  length: number,
) {
  return { appendDimension: { sheetId, dimension, length } };
}

/**
 * Sheets API v4 のクライアントを作る（設計 §2.2、§5.4）。
 * tokenProvider と同じく、リクエストごとに生成する。
 */
export function createSheetsClient({
  spreadsheetId,
  tokenProvider,
  fetch: fetchFn = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
}: SheetsClientOptions): SheetsClient {
  const baseUrl = `${API_ROOT}/${encodeURIComponent(spreadsheetId)}`;

  /** 1 回だけ要求する。API の失敗は例外にせず値で返す。 */
  async function send({
    method,
    path,
    query,
    body,
  }: ApiRequest): Promise<{ body: unknown } | SheetsApiError> {
    const token = await tokenProvider.getAccessToken();
    const search = query ? `?${new URLSearchParams(query).toString()}` : "";
    let response: Response;
    let responseBody: unknown;
    try {
      response = await fetchFn(baseUrl + path + search, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined && { "Content-Type": "application/json" }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      // 失敗の応答は、本文が途切れてもステータスで分類する
      responseBody = parseJson(
        await (response.ok ? response.text() : response.text().catch(() => "")),
      );
    } catch {
      return new SheetsApiError("network_error");
    }
    return response.ok
      ? { body: responseBody }
      : toError(response.status, responseBody);
  }

  async function request(apiRequest: ApiRequest): Promise<unknown> {
    let retries = 0;
    let tokenRenewed = false;
    for (;;) {
      const result = await send(apiRequest);
      if (!(result instanceof SheetsApiError)) return result.body;

      if (result.reason === "unauthorized" && !tokenRenewed) {
        tokenRenewed = true;
        tokenProvider.invalidate();
        continue;
      }
      const delay = RETRY_DELAYS_MS[retries];
      if (!isRetryable(result) || delay === undefined) throw result;
      retries += 1;
      // 同時に失敗したリクエストが一斉に再試行しないよう、最大 50% 延ばす
      await sleep(delay * (1 + random() / 2));
    }
  }

  async function requestParsed<T>(
    schema: z.ZodType<T>,
    apiRequest: ApiRequest,
  ): Promise<T> {
    const parsed = schema.safeParse(await request(apiRequest));
    if (!parsed.success) throw new SheetsApiError("invalid_response");
    return parsed.data;
  }

  const valuesPath = (range: string) => `/values/${encodeURIComponent(range)}`;

  const batchUpdate = (requests: unknown[]): ApiRequest => ({
    method: "POST",
    path: ":batchUpdate",
    body: { requests },
  });

  async function readValues(
    range: string,
    valueRenderOption: "UNFORMATTED_VALUE" | "FORMULA",
  ) {
    return requestParsed(valueRangeSchema, {
      method: "GET",
      path: valuesPath(range),
      query: {
        majorDimension: "ROWS",
        valueRenderOption,
      },
    });
  }

  function getSpreadsheetMeta() {
    return requestParsed(metaSchema, {
      method: "GET",
      path: "",
      query: {
        fields:
          "sheets.properties(sheetId,title,gridProperties),properties.timeZone",
      },
    });
  }

  async function findSheet(sheetName: string) {
    const { sheets } = await getSpreadsheetMeta();
    const sheet = sheets.find(({ title }) => title === sheetName);
    if (!sheet) throw new SheetsApiError("not_found");
    return sheet;
  }

  return {
    getValues: async (range) =>
      (await readValues(range, "UNFORMATTED_VALUE")).values,
    async batchGetValues(ranges) {
      const results: CellValue[][][] = [];
      for (let i = 0; i < ranges.length; i += BATCH_GET_RANGES) {
        const chunk = ranges.slice(i, i + BATCH_GET_RANGES);
        const { valueRanges } = await requestParsed(batchValuesSchema, {
          method: "GET",
          path: "/values:batchGet",
          query: [
            ...chunk.map((range): [string, string] => ["ranges", range]),
            ["majorDimension", "ROWS"],
            ["valueRenderOption", "UNFORMATTED_VALUE"],
          ],
        });
        // 数が違うと、値を別の範囲のものと取り違える
        if (valueRanges.length !== chunk.length) {
          throw new SheetsApiError("invalid_response");
        }
        results.push(...valueRanges.map(({ values }) => values));
      }
      return results;
    },
    // 囲まないと、同名の名前付き範囲があったときにそちらが優先される
    async getSheetValues(sheetName, { formulas = false } = {}) {
      const { range, values } = await readValues(
        quoteSheetName(sheetName),
        formulas ? "FORMULA" : "UNFORMATTED_VALUE",
      );
      // Google は表記だけが違うシートを読んで成功するため、そのままでは別のクラスと取り違える
      const title = range === undefined ? undefined : sheetNameOfRange(range);
      if (title !== undefined && title !== sheetName) {
        throw new SheetsApiError("invalid_request");
      }
      return values;
    },
    async updateValues(range, values) {
      await request({
        method: "PUT",
        path: valuesPath(range),
        query: { valueInputOption: "RAW" },
        body: { majorDimension: "ROWS", values },
      });
    },
    async batchUpdateValues(data) {
      if (data.length === 0) return;
      await request({
        method: "POST",
        path: "/values:batchUpdate",
        body: {
          valueInputOption: "RAW",
          data: data.map(({ range, values }) => ({
            range,
            majorDimension: "ROWS",
            values,
          })),
        },
      });
    },
    async clearValues(range) {
      await request({
        method: "POST",
        path: `${valuesPath(range)}:clear`,
        body: {},
      });
    },
    getSpreadsheetMeta,
    async addSheet(title, size) {
      if (size) {
        assertInteger(size.rows, 1, "行数");
        assertInteger(size.cols, 1, "列数");
      }
      const properties = {
        title,
        ...(size && {
          gridProperties: { rowCount: size.rows, columnCount: size.cols },
        }),
      };
      const { replies } = await requestParsed(
        addSheetSchema,
        batchUpdate([{ addSheet: { properties } }]),
      );
      return replies[0].addSheet;
    },
    async appendColumns(sheetName, count) {
      assertInteger(count, 1, "列数");
      const { sheetId } = await findSheet(sheetName);
      await request(batchUpdate([appendDimension(sheetId, "COLUMNS", count)]));
    },
    async ensureGridSize(sheetName, { minRows = 0, minCols = 0 }) {
      assertInteger(minRows, 0, "行数");
      assertInteger(minCols, 0, "列数");
      const sheet = await findSheet(sheetName);
      const rows = Math.max(0, minRows - sheet.rowCount);
      const cols = Math.max(0, minCols - sheet.columnCount);
      const requests = [
        ...(rows ? [appendDimension(sheet.sheetId, "ROWS", rows)] : []),
        ...(cols ? [appendDimension(sheet.sheetId, "COLUMNS", cols)] : []),
      ];
      if (requests.length === 0) return sheet;

      // 再試行で余分に追加されることがあるため、計算せず応答から実際の大きさを得る
      const { updatedSpreadsheet } = await requestParsed(updatedSheetsSchema, {
        method: "POST",
        path: ":batchUpdate",
        query: {
          fields:
            "updatedSpreadsheet.sheets.properties(sheetId,title,gridProperties)",
        },
        body: { requests, includeSpreadsheetInResponse: true },
      });
      const updated = updatedSpreadsheet.sheets.find(
        ({ sheetId }) => sheetId === sheet.sheetId,
      );
      if (!updated) throw new SheetsApiError("invalid_response");
      return updated;
    },
  };
}
