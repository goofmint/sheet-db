import { describe, expect, it, vi } from "vitest";
import {
  codeChallengeOf,
  createTestSpreadsheet,
  type Gh,
  type GhResult,
  parseCallback,
  parseOptions,
  randomToken,
  readClientCredentials,
  registerSecrets,
  resolveRepository,
  startIntegrationRun,
  testSecrets,
} from "./test-credentials.ts";

describe("PKCE", () => {
  it("RFC 7636 の例と同じ code_challenge になる", async () => {
    expect(
      await codeChallengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    ).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("code_verifier の形式を満たす、毎回異なる文字列を作る", () => {
    const token = randomToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(token);
  });
});

describe("readClientCredentials", () => {
  const env = { GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "dummy" };

  it("環境変数からクライアントの情報を読む", () => {
    expect(readClientCredentials(env)).toEqual({
      clientId: "client",
      clientSecret: "dummy",
    });
  });

  it.each([{ GOOGLE_CLIENT_ID: "" }, { GOOGLE_CLIENT_ID: undefined }])(
    "無いか空なら、入力値を含めずにエラーにする (%#)",
    (override) => {
      const read = () => readClientCredentials({ ...env, ...override });
      expect(read).toThrow("GOOGLE_CLIENT_ID");
      expect(read).not.toThrow("dummy");
    },
  );
});

describe("parseCallback", () => {
  const parse = (url: string) =>
    parseCallback(url, "http://localhost:8765/callback", "s1");

  it("認可コードを取り出す", () => {
    expect(parse("/callback?state=s1&code=abc")).toEqual({
      type: "code",
      code: "abc",
    });
  });

  it.each([
    "/favicon.ico",
    "/callback?code=abc",
    "/callback?state=x&code=abc",
    "//",
  ])("無関係な要求 %s は無視する", (url) => {
    expect(parse(url)).toEqual({ type: "ignored" });
  });

  it.each([
    ["error=access_denied", "access_denied"],
    ["error=%1B%5B31m", "unknown_error"],
    ["", "unknown_error"],
  ])("拒否された応答（%s）は %s とする", (query, error) => {
    expect(parse(`/callback?state=s1&${query}`)).toEqual({
      type: "denied",
      error,
    });
  });
});

describe("createTestSpreadsheet", () => {
  const create = (response: Response) => {
    const fetchFn = vi.fn<typeof fetch>(() => Promise.resolve(response));
    return { fetchFn, result: createTestSpreadsheet("dummy-token", fetchFn) };
  };

  it("sheetdb-test という名前で作り、ID を返す", async () => {
    const { fetchFn, result } = create(
      Response.json({ spreadsheetId: "new-id" }),
    );
    expect(await result).toBe("new-id");
    const init = fetchFn.mock.calls[0]?.[1];
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer dummy-token",
    );
    expect(JSON.parse(init?.body as string)).toEqual({
      properties: { title: "sheetdb-test" },
    });
  });

  it("失敗したら、応答の本文を含めずにエラーにする", async () => {
    const error: unknown = await create(
      new Response("dummy-body", { status: 403 }),
    ).result.catch((e: unknown) => e);
    expect(String(error)).toContain("HTTP 403");
    expect(String(error)).not.toContain("dummy");
  });

  it.each(["not json", "{}"])(
    "成功応答が不正（%s）ならエラーにする",
    async (body) => {
      await expect(create(new Response(body)).result).rejects.toThrow("解釈");
    },
  );
});

describe("parseOptions", () => {
  it.each([
    [[], { register: false, run: false }],
    [["--register"], { register: true, run: false }],
    [["--run", "--register"], { register: true, run: true }],
  ])("%j を読む", (args, expected) => {
    expect(parseOptions(args)).toEqual(expected);
  });

  it("--run だけの指定はエラーにする", () => {
    expect(() => parseOptions(["--run"])).toThrow("--register");
  });

  it("知らない指定は、その内容を含めずにエラーにする", () => {
    const parse = () => parseOptions(["--register", "dummy"]);
    expect(parse).toThrow("使えるオプション");
    expect(parse).not.toThrow("dummy");
  });
});

const REPOSITORY = "https://github.com/owner/repo";
const ok = (stdout = ""): GhResult => ({ status: 0, stdout, stderr: "" });
const failed = (stderr: string): GhResult => ({
  status: 1,
  stdout: "",
  stderr,
});

describe("resolveRepository", () => {
  it("ログインを確かめてから、リポジトリの URL を返す", () => {
    const gh = vi
      .fn<Gh>()
      .mockReturnValueOnce(ok())
      .mockReturnValueOnce(ok(JSON.stringify({ url: REPOSITORY })));
    expect(resolveRepository(gh)).toBe(REPOSITORY);
    expect(gh.mock.calls.map(([args]) => args.join(" "))).toEqual([
      "auth status",
      "repo view --json url",
    ]);
  });

  it("gh が無ければ、その旨のエラーにする", () => {
    const gh: Gh = () => ({
      ...failed(""),
      status: null,
      error: new Error("spawnSync gh ENOENT"),
    });
    expect(() => resolveRepository(gh)).toThrow("gh を実行できません");
  });

  it("未ログインなら、リポジトリを調べずにエラーにする", () => {
    const gh = vi.fn<Gh>(() => failed("not logged in\n"));
    expect(() => resolveRepository(gh)).toThrow(
      /gh にログインしていません.*\nnot logged in$/,
    );
    expect(gh).toHaveBeenCalledTimes(1);
  });

  it("GitHub の remote が無ければエラーにする", () => {
    const gh = vi
      .fn<Gh>()
      .mockReturnValueOnce(ok())
      .mockReturnValueOnce(failed("no git remotes found"));
    expect(() => resolveRepository(gh)).toThrow("リポジトリを特定できません");
  });

  it.each(["not json", "{}"])("出力が不正（%s）ならエラーにする", (output) => {
    expect(() => resolveRepository(() => ok(output))).toThrow("解釈");
  });
});

describe("registerSecrets", () => {
  const secrets = testSecrets({
    spreadsheetId: "dummy-sheet",
    clientId: "dummy-client",
    clientSecret: "dummy-secret",
    refreshToken: "dummy-refresh",
  });

  it("4 つの値を標準入力だけで渡し、ログに出さない", () => {
    const gh = vi.fn<Gh>(() => ok());
    const log = vi.fn<(message: string) => void>();
    registerSecrets(gh, REPOSITORY, secrets, log);
    const set = (name: string) => ["secret", "set", name, "--repo", REPOSITORY];
    expect(gh.mock.calls).toEqual([
      [set("TEST_SPREADSHEET_ID"), "dummy-sheet"],
      [set("TEST_GOOGLE_CLIENT_ID"), "dummy-client"],
      [set("TEST_GOOGLE_CLIENT_SECRET"), "dummy-secret"],
      [set("TEST_GOOGLE_REFRESH_TOKEN"), "dummy-refresh"],
    ]);
    expect(log).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(log.mock.calls)).not.toContain("dummy");
  });

  it("失敗したらそこで止め、値を伏せたエラーにする", () => {
    const gh = vi
      .fn<Gh>()
      .mockReturnValueOnce(ok())
      .mockReturnValueOnce(failed("HTTP 403: dummy-client"));
    const register = () => {
      registerSecrets(gh, REPOSITORY, secrets, () => undefined);
    };
    expect(register).toThrow(
      /^TEST_GOOGLE_CLIENT_ID を登録できません.*\nHTTP 403: \*{3}$/,
    );
    expect(gh).toHaveBeenCalledTimes(2);
  });
});

describe("startIntegrationRun", () => {
  const runs = (...ids: number[]) =>
    ok(
      JSON.stringify(
        ids.map((id) => ({ databaseId: id, url: `${REPOSITORY}/runs/${id}` })),
      ),
    );
  /** `gh run list` の結果を順に返す。最後の結果は繰り返す */
  const start = (lists: GhResult[], dispatched = ok()) => {
    const gh = vi.fn<Gh>(([command]) =>
      command === "workflow"
        ? dispatched
        : ((lists.length > 1 ? lists.shift() : lists[0]) ?? ok("[]")),
    );
    const sleep = vi.fn(() => Promise.resolve());
    return { gh, sleep, result: startIntegrationRun(gh, REPOSITORY, sleep) };
  };

  it("開始前に無かった実行が現れるまで待ち、その URL を返す", async () => {
    const { gh, sleep, result } = start([runs(1), runs(1), runs(2, 1)]);
    expect(await result).toBe(`${REPOSITORY}/runs/2`);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(gh.mock.calls.map(([args]) => args.slice(0, 2).join(" "))).toEqual([
      "run list",
      "workflow run",
      "run list",
      "run list",
    ]);
    expect(gh.mock.calls[1]?.[0]).toEqual([
      "workflow",
      "run",
      "integration.yml",
      "--repo",
      REPOSITORY,
    ]);
  });

  it("実行が現れなければ undefined を返す", async () => {
    const { sleep, result } = start([runs(1)]);
    expect(await result).toBeUndefined();
    expect(sleep).toHaveBeenCalledTimes(10);
  });

  it("開始できなければ、待たずにエラーにする", async () => {
    const { sleep, result } = start([runs()], failed("HTTP 404"));
    await expect(result).rejects.toThrow("開始できません");
    expect(sleep).not.toHaveBeenCalled();
  });
});
