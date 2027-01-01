import { describe, expect, it, vi } from "vitest";
import { GoogleAuthError } from "../google/index.ts";
import { createSheetsClient, SheetsApiError } from "./index.ts";

const BASE = "https://sheets.googleapis.com/v4/spreadsheets/dummy-sheet";

type Reply = Response | Error;

/** 応答を順に返すクライアント。用意した数を超えて呼ばれたら失敗する。 */
function setup(...replies: Reply[]) {
  const fetchFn = vi.fn<typeof fetch>(() => {
    const reply = replies.shift();
    if (!reply) throw new Error("想定外の fetch 呼び出し");
    return reply instanceof Error
      ? Promise.reject(reply)
      : Promise.resolve(reply);
  });
  const sleep = vi.fn<(ms: number) => Promise<void>>(() => Promise.resolve());
  let generation = 1;
  const tokenProvider = {
    getAccessToken: vi.fn(() => Promise.resolve(`dummy-token-${generation}`)),
    invalidate: vi.fn(() => {
      generation += 1;
    }),
  };
  const client = createSheetsClient({
    spreadsheetId: "dummy-sheet",
    tokenProvider,
    fetch: fetchFn,
    sleep,
    random: () => 0,
  });

  /** n 番目に送った要求の内容 */
  function sent(n = 0) {
    const [input, init] = fetchFn.mock.calls[n]!;
    const url = new URL(input as string);
    return {
      method: init?.method,
      url: url.origin + url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: init?.headers,
      body:
        init?.body === undefined
          ? undefined
          : (JSON.parse(init.body as string) as unknown),
    };
  }
  return { client, fetchFn, sleep, tokenProvider, sent };
}

const ok = (body: unknown = {}) => Response.json(body);
const failure = (status: number, error: object = {}) =>
  Response.json({ error: { code: status, ...error } }, { status });
const meta = (rowCount = 1000, columnCount = 26) =>
  ok({
    properties: { timeZone: "Asia/Tokyo" },
    sheets: [
      {
        properties: {
          sheetId: 7,
          title: "Posts",
          gridProperties: { rowCount, columnCount },
        },
      },
      { properties: { sheetId: 8, title: "Chart" } },
    ],
  });

async function catchError(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof SheetsApiError)) {
    throw new Error("SheetsApiError が発生しませんでした");
  }
  return error;
}

describe("値の読み書き", () => {
  it("getValues は書式なしの値を行ごとに取得する", async () => {
    const values = [["a", 1, true], [], ["", 2]];
    const { client, sent } = setup(ok({ values }));

    expect(await client.getValues("'It''s 1'!A1:C3")).toEqual(values);
    expect(sent()).toEqual({
      method: "GET",
      url: `${BASE}/values/${encodeURIComponent("'It''s 1'!A1:C3")}`,
      query: {
        majorDimension: "ROWS",
        valueRenderOption: "UNFORMATTED_VALUE",
      },
      headers: { Authorization: "Bearer dummy-token-1" },
      body: undefined,
    });
  });

  it("値が無い範囲は空配列を返す", async () => {
    const { client } = setup(ok({ range: "Posts!A1:B2" }));
    expect(await client.getValues("Posts!A1:B2")).toEqual([]);
  });

  it("batchGetValues は 40 個ずつに分けて読み、指定した順に返す", async () => {
    const ranges = Array.from({ length: 41 }, (_, i) => `'S${i}'!1:2`);
    const { client, fetchFn } = setup(
      ok({ valueRanges: ranges.slice(0, 40).map((r) => ({ values: [[r]] })) }),
      ok({ valueRanges: [{ range: "S40!A1:Z2" }] }),
    );

    expect(await client.batchGetValues(ranges)).toEqual([
      ...ranges.slice(0, 40).map((r) => [[r]]),
      [],
    ]);
    const urls = fetchFn.mock.calls.map(([input]) => new URL(input as string));
    expect(urls.map((url) => url.searchParams.getAll("ranges"))).toEqual([
      ranges.slice(0, 40),
      ranges.slice(40),
    ]);
    expect(urls[0]?.origin + (urls[0]?.pathname ?? "")).toBe(
      `${BASE}/values:batchGet`,
    );
    expect(urls[0]?.searchParams.get("valueRenderOption")).toBe(
      "UNFORMATTED_VALUE",
    );
  });

  it("batchGetValues は範囲が無ければ要求せず、数の違う応答は拒否する", async () => {
    const { client, fetchFn } = setup(ok({ valueRanges: [] }));
    expect(await client.batchGetValues([])).toEqual([]);
    expect(fetchFn).not.toHaveBeenCalled();
    const error = await catchError(client.batchGetValues(["'A'!1:2"]));
    expect(error.reason).toBe("invalid_response");
  });

  it("getSheetValues はシート名を必ず囲んで全体を取得する", async () => {
    const { client, sent } = setup(ok({ values: [["objectId"]] }));

    expect(await client.getSheetValues("_Users")).toEqual([["objectId"]]);
    expect(sent().url).toBe(`${BASE}/values/'_Users'`);
  });

  it.each(["Posts!A1:Z1000", "'Posts'!A1:Z1000"])(
    "getSheetValues は、読んだ範囲 %s と大文字小文字だけが違う名前を拒否する",
    async (range) => {
      const reply = () => ok({ range, values: [["objectId"]] });
      const { client, fetchFn } = setup(reply(), reply());

      expect(await client.getSheetValues("Posts")).toEqual([["objectId"]]);
      const error = await catchError(client.getSheetValues("posts"));
      expect(error.reason).toBe("invalid_request");
      expect(fetchFn).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    [undefined, "UNFORMATTED_VALUE"],
    [{ formulas: true }, "FORMULA"],
  ])("getSheetValues(%j) は %s で読む", async (options, expected) => {
    const { client, sent } = setup(ok());
    await client.getSheetValues("Posts", options);
    expect(sent().query).toMatchObject({ valueRenderOption: expected });
  });

  it("updateValues は RAW で書く", async () => {
    const { client, sent } = setup(ok());
    await client.updateValues("Posts!A3:B3", [["=1+1", ""]]);

    expect(sent()).toEqual({
      method: "PUT",
      url: `${BASE}/values/Posts!A3%3AB3`,
      query: { valueInputOption: "RAW" },
      headers: {
        Authorization: "Bearer dummy-token-1",
        "Content-Type": "application/json",
      },
      body: { majorDimension: "ROWS", values: [["=1+1", ""]] },
    });
  });

  it("batchUpdateValues は複数の範囲を 1 回で書く", async () => {
    const { client, fetchFn, sent } = setup(ok());
    await client.batchUpdateValues([
      { range: "Posts!A3", values: [["x"]] },
      { range: "Posts!C3", values: [[1]] },
    ]);

    expect(fetchFn).toHaveBeenCalledOnce();
    expect(sent()).toMatchObject({
      method: "POST",
      url: `${BASE}/values:batchUpdate`,
      query: {},
      body: {
        valueInputOption: "RAW",
        data: [
          { range: "Posts!A3", majorDimension: "ROWS", values: [["x"]] },
          { range: "Posts!C3", majorDimension: "ROWS", values: [[1]] },
        ],
      },
    });
  });

  it("batchUpdateValues は書く範囲が無ければ何も送らない", async () => {
    const { client, fetchFn } = setup();
    await client.batchUpdateValues([]);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("clearValues は範囲の値を消す", async () => {
    const { client, sent } = setup(ok());
    await client.clearValues("Posts!A3:Z3");

    expect(sent()).toMatchObject({
      method: "POST",
      url: `${BASE}/values/Posts!A3%3AZ3:clear`,
      body: {},
    });
  });
});

describe("シートの操作", () => {
  it("getSpreadsheetMeta は必要な項目だけを取得する", async () => {
    const { client, sent } = setup(meta());

    expect(await client.getSpreadsheetMeta()).toEqual({
      timeZone: "Asia/Tokyo",
      sheets: [
        { sheetId: 7, title: "Posts", rowCount: 1000, columnCount: 26 },
        { sheetId: 8, title: "Chart", rowCount: 0, columnCount: 0 },
      ],
    });
    expect(sent()).toMatchObject({
      method: "GET",
      url: BASE,
      query: {
        fields:
          "sheets.properties(sheetId,title,gridProperties),properties.timeZone",
      },
    });
  });

  it("addSheet は大きさを指定してシートを追加する", async () => {
    const gridProperties = { rowCount: 100, columnCount: 12 };
    const { client, sent } = setup(
      ok({
        replies: [
          {
            addSheet: {
              properties: { sheetId: 9, title: "_Files", gridProperties },
            },
          },
        ],
      }),
    );

    expect(await client.addSheet("_Files", { rows: 100, cols: 12 })).toEqual({
      sheetId: 9,
      title: "_Files",
      ...gridProperties,
    });
    expect(sent()).toMatchObject({
      method: "POST",
      url: `${BASE}:batchUpdate`,
      body: {
        requests: [
          { addSheet: { properties: { title: "_Files", gridProperties } } },
        ],
      },
    });
  });

  it("appendColumns は列を足す", async () => {
    const { client, sent } = setup(meta(), ok());
    await client.appendColumns("Posts", 3);

    expect(sent(1)).toMatchObject({
      method: "POST",
      url: `${BASE}:batchUpdate`,
      body: {
        requests: [
          { appendDimension: { sheetId: 7, dimension: "COLUMNS", length: 3 } },
        ],
      },
    });
  });

  const updated = (rowCount: number, columnCount: number, sheetId = 7) =>
    ok({
      updatedSpreadsheet: {
        sheets: [
          {
            properties: {
              sheetId,
              title: "Posts",
              gridProperties: { rowCount, columnCount },
            },
          },
        ],
      },
    });

  it("ensureGridSize は足りない行と列だけを 1 回で足す", async () => {
    const { client, sent } = setup(meta(10, 5), updated(12, 8));

    expect(
      await client.ensureGridSize("Posts", { minRows: 12, minCols: 8 }),
    ).toEqual({ sheetId: 7, title: "Posts", rowCount: 12, columnCount: 8 });
    expect(sent(1)).toMatchObject({
      method: "POST",
      url: `${BASE}:batchUpdate`,
      query: {
        fields:
          "updatedSpreadsheet.sheets.properties(sheetId,title,gridProperties)",
      },
    });
    expect(sent(1).body).toEqual({
      requests: [
        { appendDimension: { sheetId: 7, dimension: "ROWS", length: 2 } },
        { appendDimension: { sheetId: 7, dimension: "COLUMNS", length: 3 } },
      ],
      includeSpreadsheetInResponse: true,
    });
  });

  it("ensureGridSize は再試行で余分に増えた実際の大きさを返す", async () => {
    const { client } = setup(
      meta(10, 5),
      new TypeError("network"),
      updated(14, 5),
    );
    expect(await client.ensureGridSize("Posts", { minRows: 12 })).toMatchObject(
      { rowCount: 14 },
    );
  });

  it("ensureGridSize は応答に対象のシートが無ければ invalid_response", async () => {
    const { client } = setup(meta(10, 5), updated(12, 5, 99));
    const error = await catchError(
      client.ensureGridSize("Posts", { minRows: 12 }),
    );
    expect(error.reason).toBe("invalid_response");
  });

  it("不正な行数・列数は何も送らずに拒否する", async () => {
    const { client, fetchFn } = setup();
    for (const value of [Number.NaN, -1, 1.5]) {
      await expect(
        client.ensureGridSize("Posts", { minRows: value }),
      ).rejects.toThrow(RangeError);
      await expect(
        client.ensureGridSize("Posts", { minCols: value }),
      ).rejects.toThrow(RangeError);
      await expect(client.appendColumns("Posts", value)).rejects.toThrow(
        RangeError,
      );
      await expect(
        client.addSheet("Posts", { rows: 1, cols: value }),
      ).rejects.toThrow(RangeError);
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("ensureGridSize は足りていれば変更しない", async () => {
    const { client, fetchFn } = setup(meta(10, 5));

    expect(await client.ensureGridSize("Posts", { minCols: 5 })).toMatchObject({
      rowCount: 10,
      columnCount: 5,
    });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("シートが無ければ not_found", async () => {
    const { client } = setup(meta());
    const error = await catchError(client.appendColumns("Nothing", 1));
    expect(error.reason).toBe("not_found");
  });
});

describe("再試行", () => {
  it("429 / 5xx / 通信エラーは間隔を延ばしながら再試行する", async () => {
    const { client, sleep, fetchFn } = setup(
      failure(429),
      failure(503),
      new TypeError("network"),
      ok({ values: [[1]] }),
    );

    expect(await client.getValues("Posts!A1")).toEqual([[1]]);
    expect(sleep.mock.calls).toEqual([[500], [1000], [2000]]);
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it("間隔にジッターを加える", async () => {
    const replies = [failure(500), ok()];
    const sleep = vi.fn<(ms: number) => Promise<void>>(() => Promise.resolve());
    const client = createSheetsClient({
      spreadsheetId: "dummy-sheet",
      tokenProvider: {
        getAccessToken: () => Promise.resolve("dummy-token"),
        invalidate: () => undefined,
      },
      fetch: () => Promise.resolve(replies.shift()!),
      sleep,
      random: () => 0.5,
    });
    await client.clearValues("Posts!A3");
    expect(sleep.mock.calls).toEqual([[625]]);
  });

  it.each([
    [429, "rate_limited"],
    [500, "server_error"],
  ])("%i が続けば 3 回の再試行後に失敗する", async (status, reason) => {
    const { client, fetchFn } = setup(
      ...Array.from({ length: 4 }, () => failure(status)),
    );
    const error = await catchError(client.updateValues("Posts!A3", [["x"]]));

    expect(error).toMatchObject({ status, reason });
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it("通信エラーが続けば network_error", async () => {
    const { client } = setup(
      ...Array.from({ length: 4 }, () => new TypeError("network")),
    );
    const error = await catchError(client.getValues("Posts!A1"));
    expect(error).toMatchObject({ status: undefined, reason: "network_error" });
  });

  it.each([
    { errors: [{ reason: "quotaExceeded" }] },
    { errors: [{ reason: "userRateLimitExceeded" }] },
    { details: [{ "@type": "x" }, { reason: "RATE_LIMIT_EXCEEDED" }] },
    { status: "RESOURCE_EXHAUSTED" },
  ])("クォータ超過の 403 は 429 と同じく再試行する: %j", async (error) => {
    const { client, sleep } = setup(failure(403, error), ok());
    await client.clearValues("Posts!A3");
    expect(sleep).toHaveBeenCalledOnce();
  });

  it.each([
    [400, "INVALID_ARGUMENT", "invalid_request"],
    [403, "PERMISSION_DENIED", "permission_denied"],
    [404, "NOT_FOUND", "not_found"],
  ])("%i は再試行しない", async (status, googleReason, reason) => {
    const { client, sleep } = setup(failure(status, { status: googleReason }));
    const error = await catchError(client.getValues("Posts!A1"));

    expect(error).toMatchObject({ status, reason, googleReason });
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("認証", () => {
  it("401 ならトークンを取り直して 1 回だけ再試行する", async () => {
    const { client, tokenProvider, sleep, sent } = setup(failure(401), ok());
    await client.clearValues("Posts!A3");

    expect(tokenProvider.invalidate).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
    expect(sent(1).headers).toMatchObject({
      Authorization: "Bearer dummy-token-2",
    });
  });

  it("取り直しても 401 なら unauthorized", async () => {
    const { client, tokenProvider } = setup(failure(401), failure(401));
    const error = await catchError(client.getValues("Posts!A1"));

    expect(error).toMatchObject({ status: 401, reason: "unauthorized" });
    expect(tokenProvider.invalidate).toHaveBeenCalledOnce();
  });

  it("トークンを取得できなければ GoogleAuthError をそのまま投げる", async () => {
    const { client, tokenProvider, fetchFn } = setup();
    tokenProvider.getAccessToken.mockRejectedValue(
      new GoogleAuthError("refresh_token_revoked"),
    );

    await expect(client.getValues("Posts!A1")).rejects.toBeInstanceOf(
      GoogleAuthError,
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("エラーの内容", () => {
  it("トークン・URL・Google のメッセージを含めない", async () => {
    const { client } = setup(
      failure(400, {
        message: "Invalid value: cell-content dummy-token-1",
        status: "Bearer dummy-token-1",
      }),
    );
    const error = await catchError(client.getValues("Posts!A1"));

    const text = `${String(error)} ${JSON.stringify(error)}`;
    expect(text).not.toMatch(/dummy|cell-content|https/);
    expect(error.googleReason).toBeUndefined();
    expect(error.cause).toBeUndefined();
  });

  it.each([
    ["JSON でない", new Response("<html>")],
    ["形が違う", ok({ values: "x" })],
  ])("成功応答が%sなら invalid_response", async (_, response) => {
    const { client } = setup(response);
    const error = await catchError(client.getValues("Posts!A1"));
    expect(error.reason).toBe("invalid_response");
  });
});
