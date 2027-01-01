/**
 * Google Sheets の結合テスト（設計 §9）に使う認証情報を取得し、
 * テスト用のスプレッドシートを作る。
 *
 *   GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... node scripts/get-test-credentials.mjs --register
 *
 *   --register  取得した値を表示せず、gh で GitHub Actions のシークレットに登録する
 *   --run       登録後に結合テストのワークフローを実行する（--register が必要）
 *
 * OAuth クライアントには、リダイレクト URI として下の REDIRECT_URI を登録しておく。
 * --register が無ければ、取得した値を端末に 1 回だけ表示する。ファイルには保存しない。
 */
import { spawnSync } from "node:child_process";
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
  parseOptions,
  randomToken,
  readClientCredentials,
  registerSecrets,
  resolveRepository,
  startIntegrationRun,
  testSecrets,
} from "./test-credentials.ts";

const PORT = 8765;
const REDIRECT_URI = `http://localhost:${PORT}/callback`;

/** 途中経過は標準エラーに出し、標準出力には（--register が無いときの）結果の 4 行だけを出す。 */
const log = (message) => process.stderr.write(`${message}\n`);

const gh = (args, input) => spawnSync("gh", args, { input, encoding: "utf8" });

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
  const options = parseOptions(process.argv.slice(2));
  const { clientId, clientSecret } = readClientCredentials(process.env);
  if (!options.register && !process.stdout.isTTY) {
    throw new Error(
      "秘匿情報をファイルやログに残さないため、端末で直接実行するか、--register を指定してください",
    );
  }
  // 登録できない環境なら、認可やスプレッドシートの作成の前に止める
  const repository = options.register ? resolveRepository(gh) : undefined;
  if (repository) log(`シークレットの登録先: ${repository}`);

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

  const secrets = testSecrets({
    spreadsheetId,
    clientId,
    clientSecret,
    refreshToken,
  });

  if (!repository) {
    log("次の 4 つを GitHub Actions のシークレットに登録してください:\n");
    for (const [name, value] of Object.entries(secrets)) {
      process.stdout.write(`${name}=${value}\n`);
    }
    return;
  }

  registerSecrets(gh, repository, secrets, log);
  log(
    "スコープが drive.file のため、TEST_SPREADSHEET_ID に使えるのはこのスクリプトが作成したスプレッドシートだけです。" +
      "別のスプレッドシートの ID に変えると 404 になります。",
  );
  if (options.run) {
    const url = await startIntegrationRun(gh, repository);
    log(
      url
        ? `結合テストを開始しました: ${url}`
        : "結合テストを開始しましたが、実行の URL を取得できません。GitHub の Actions の画面で確認してください",
    );
  }
}

try {
  await main();
} catch (error) {
  log(`エラー: ${error instanceof Error ? error.message : "不明なエラー"}`);
  process.exitCode = 1;
}
