/**
 * Google Sheets の結合テスト（設計 §9）に使う認証情報を取得し、
 * テスト用のスプレッドシートを作る。
 *
 *   GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... node scripts/get-test-credentials.mjs
 *
 * OAuth クライアントには、リダイレクト URI として下の REDIRECT_URI を登録しておく。
 * 取得した値は端末に 1 回表示するだけで、ファイルには保存しない。
 */
import { createServer } from "node:http";
import process from "node:process";
import {
  buildAuthorizationUrl,
  createGoogleTokenProvider,
  exchangeAuthorizationCode,
} from "../src/google/index.ts";
import {
  codeChallengeOf,
  createTestSpreadsheet,
  parseCallback,
  randomToken,
} from "./test-credentials.ts";

const PORT = 8765;
const REDIRECT_URI = `http://localhost:${PORT}/callback`;

/** 途中経過は標準エラーに出し、標準出力には結果の 4 行だけを出す。 */
const log = (message) => process.stderr.write(`${message}\n`);

/** 認可の応答を 1 回だけ待ち、認可コードを返す。`onListening` は待ち受けの開始後に呼ぶ。 */
function waitForCode(state, onListening) {
  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      const result = parseCallback(request.url ?? "/", REDIRECT_URI, state);
      const reply = (status, text) =>
        response
          .writeHead(status, {
            "Content-Type": "text/plain; charset=utf-8",
            Connection: "close",
          })
          .end(text);
      if (result.type === "ignored") {
        reply(404, "Not Found");
        return;
      }
      server.close();
      if (result.type === "code") {
        reply(200, "認可を受け取りました。端末に戻ってください。");
        resolve(result.code);
      } else {
        reply(400, "認可されませんでした。端末に戻ってください。");
        reject(new Error(`Google で認可されませんでした（${result.error}）`));
      }
    });
    server.once("error", reject);
    // 外部から接続できないよう、ループバックだけで待ち受ける
    server.listen(PORT, "localhost", onListening);
  });
}

async function main() {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } =
    process.env;
  if (!clientId || !clientSecret) {
    throw new Error(
      "環境変数 GOOGLE_CLIENT_ID と GOOGLE_CLIENT_SECRET を指定してください",
    );
  }
  if (!process.stdout.isTTY) {
    throw new Error(
      "秘匿情報をファイルやログに残さないため、端末で直接実行してください",
    );
  }

  const state = randomToken();
  const codeVerifier = randomToken();
  const url = buildAuthorizationUrl({
    clientId,
    redirectUri: REDIRECT_URI,
    state,
    codeChallenge: await codeChallengeOf(codeVerifier),
  });
  const code = await waitForCode(state, () => {
    log(`OAuth クライアントのリダイレクト URI: ${REDIRECT_URI}`);
    log(`次の URL をこのマシンのブラウザで開いて許可してください:\n\n${url}\n`);
  });

  const refreshToken = await exchangeAuthorizationCode({
    clientId,
    clientSecret,
    code,
    redirectUri: REDIRECT_URI,
    codeVerifier,
  });
  // テストと同じく、リフレッシュトークンから取得したアクセストークンで作る
  const accessToken = await createGoogleTokenProvider({
    clientId,
    clientSecret,
    refreshToken,
  }).getAccessToken();
  const spreadsheetId = await createTestSpreadsheet(accessToken);

  log("次の 4 つを GitHub Actions のシークレットに登録してください:\n");
  process.stdout.write(
    [
      `TEST_SPREADSHEET_ID=${spreadsheetId}`,
      `TEST_GOOGLE_CLIENT_ID=${clientId}`,
      `TEST_GOOGLE_CLIENT_SECRET=${clientSecret}`,
      `TEST_GOOGLE_REFRESH_TOKEN=${refreshToken}`,
      "",
    ].join("\n"),
  );
}

try {
  await main();
} catch (error) {
  log(`エラー: ${error instanceof Error ? error.message : "不明なエラー"}`);
  process.exitCode = 1;
}
