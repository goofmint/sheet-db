import { describe, expect, it } from "vitest";
import {
  createFakeHost,
  json,
  NETWORK_ERROR,
  type Reply,
} from "../../test/fake-host.ts";
import { verifyApiToken } from "./verify-token.ts";

const TOKEN = "cfut_dummy";
const USER_URL = "https://api.cloudflare.com/client/v4/user/tokens/verify";
const ACCOUNT_URL =
  "https://api.cloudflare.com/client/v4/accounts/account-1/tokens/verify";

describe("verifyApiToken", () => {
  it("有効なら undefined を返し、リダイレクトには従わない", async () => {
    const { host, requests } = createFakeHost([
      json({ success: true, errors: [], result: { status: "active" } }),
    ]);
    expect(await verifyApiToken(host, "account-1", TOKEN)).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: USER_URL,
      init: {
        method: "GET",
        headers: { Authorization: `Bearer ${TOKEN}` },
        redirect: "error",
      },
    });
  });

  it("アカウント所有のトークンは、そのアカウントの確認先に問い合わせる", async () => {
    const { host, requests } = createFakeHost([
      json({ success: true, result: { status: "active" } }),
    ]);
    expect(
      await verifyApiToken(host, "account-1", "cfat_dummy"),
    ).toBeUndefined();
    expect(requests.map(({ url }) => url)).toEqual([ACCOUNT_URL]);
  });

  it("接頭辞の無い旧形式は、ユーザー、アカウントの順に確認する", async () => {
    const active = () => json({ success: true, result: { status: "active" } });
    const rejected = (message: string) =>
      json({ success: false, errors: [{ code: 1000, message }] }, 401);

    const user = createFakeHost([active()]);
    expect(
      await verifyApiToken(user.host, "account-1", "dummy"),
    ).toBeUndefined();
    expect(user.requests.map(({ url }) => url)).toEqual([USER_URL]);

    const account = createFakeHost([rejected("user"), active()]);
    expect(
      await verifyApiToken(account.host, "account-1", "dummy"),
    ).toBeUndefined();
    expect(account.requests.map(({ url }) => url)).toEqual([
      USER_URL,
      ACCOUNT_URL,
    ]);

    const neither = createFakeHost([rejected("first"), rejected("second")]);
    expect(await verifyApiToken(neither.host, "account-1", "dummy")).toContain(
      "first",
    );
  });

  it.each<[string, Reply, string]>([
    [
      "無効なトークン",
      json(
        {
          success: false,
          errors: [{ code: 1000, message: `Invalid API Token ${TOKEN}` }],
          result: null,
        },
        401,
      ),
      "Invalid API Token ***（コード 1000）",
    ],
    ["理由の無い拒否", json({ success: false }, 403), "HTTP 403"],
    [
      "期限切れ",
      json({ success: true, result: { status: "expired" } }),
      "expired",
    ],
    ["状態が無い", json({ success: true }), "不明"],
    ["サーバーエラー", json({ success: false }, 500), "HTTP 500"],
    ["回数制限", json({ success: false }, 429), "HTTP 429"],
    ["想定外の JSON", json([]), "正しい応答がありません"],
    ["JSON でない応答", new Response("<html>"), "読み取れません"],
    ["通信エラー", NETWORK_ERROR, "接続できない"],
  ])("%s は理由を返す", async (_, reply, expected) => {
    const reason = await verifyApiToken(
      createFakeHost([reply]).host,
      "account-1",
      TOKEN,
    );
    expect(reason).toContain(expected);
    expect(reason).not.toContain(TOKEN);
  });
});
