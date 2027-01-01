# SheetDB セットアップガイド

SheetDB を自分の Cloudflare アカウントで動かし、Google スプレッドシートにつなぐまでの手順。手動でのデプロイ、カスタムドメインの詳細、更新、ロールバックは [デプロイガイド](deploy.md)、仕様は [基本設計](design.md) を参照する。

例の `my-app`（Worker 名）、`<ホスト名>`、`<Application ID>` は自分の値に置き換える。コマンドはリポジトリのルートで実行する。

## 1. 全体の流れ

1. Cloudflare と Google Cloud を準備する（§2）
2. `sheetdb init` でデプロイする（§3）
3. 開いたブラウザで Google と連携する（§4）
4. 動作を確認する（§5）

## 2. 準備

### 2.1 手元の環境

Node.js 24 以上と pnpm が必要。

```bash
git clone https://github.com/goofmint/sheet-db.git
cd sheet-db
pnpm install --frozen-lockfile
```

### 2.2 Cloudflare

1. Cloudflare アカウントを作る。
2. `workers.dev` のサブドメインを [登録画面](https://dash.cloudflare.com/?to=/:account/workers/onboarding) で登録する。カスタムドメインだけを使う場合も必要。
3. ログインする。

   ```bash
   pnpm --filter @sheetdb/server exec wrangler login
   ```

利用できるアカウントが複数ある場合は、使うアカウントの ID を環境変数 `CLOUDFLARE_ACCOUNT_ID` に設定する。

Worker のホスト名は次のどちらかになる。Google の設定で使うので、先に決めておく。

- `<Worker 名>.<アカウントのサブドメイン>.workers.dev`
- カスタムドメイン（例: `api.example.com`）。同じ Cloudflare アカウントで管理しているドメインに限る

### 2.3 Google Cloud

[Google Cloud コンソール](https://console.cloud.google.com/) で準備する。同じ手順は `sheetdb init` の途中でも表示される。

1. プロジェクトを作るか、既存のものを選ぶ。以下はすべて同じプロジェクトで行う。
2. 「API とサービス」→「ライブラリ」で、次の 3 つを有効にする。
   - Google Sheets API
   - Google Drive API
   - Google Picker API
3. OAuth 同意画面を設定し、スコープ `https://www.googleapis.com/auth/drive.file` を追加する。公開ステータスは「本番環境」にする。「テスト」のままだと、7 日で連携が切れる。
4. 「認証情報」で OAuth クライアント ID を作る。
   - 種類: ウェブ アプリケーション
   - 承認済みのリダイレクト URI: `https://<ホスト名>/setup/oauth/callback`
5. 「認証情報」で、Google Picker 用の API キーを作る。
   - API の制限: Google Picker API だけ
   - アプリケーションの制限: HTTP リファラー。次の 2 つを両方とも登録する
     - `https://<ホスト名>/*`
     - `https://docs.google.com/*`
6. プロジェクトの「ダッシュボード」で、プロジェクト番号を控える。数字だけの値で、プロジェクト ID とは別のもの。

API キーは Google 連携の画面でブラウザに渡るため、5 の制限を必ず付ける。

### 2.4 ファイルの保存先

| 保存先 | 準備 |
|---|---|
| Cloudflare R2 | バケット、対象バケットの読み書きだけを許可した R2 API トークン、公開 URL（カスタムドメインか `r2.dev`） |
| その他の S3 互換ストレージ | バケット、読み書きできるアクセスキー、匿名での読み取りの許可 |
| Google Drive | 保存先のフォルダ。連携の画面で選ぶ |

ファイルはストレージの URL から直接配信される。**URL を知っていれば誰でも取得できる**ため、公開できないファイルの保存には使わない。

## 3. `sheetdb init` でデプロイする

§2.1 で取得したリポジトリの中で、npm パッケージ `sheetdb` を実行する。Worker 本体はパッケージに含まれないため、リポジトリの外では動かない。

```bash
npx sheetdb@latest init
```

リポジトリのソースから動かす場合（未公開の変更を試すときなど）は、`npx sheetdb@latest` の代わりにビルドした CLI を使う。

```bash
pnpm --filter sheetdb run build
node packages/cli/dist/index.js init
```

### 3.1 質問の内容

| 質問 | 説明 |
|---|---|
| プロジェクト名 | 100 文字以内の名前 |
| Worker 名 | 英小文字・数字・ハイフンの 63 文字以内。プロジェクト名から候補が作られる |
| カスタムドメイン | 使わなければ空のまま Enter |
| ファイルの保存先 | S3 互換ストレージか Google Drive |
| Cloudflare R2 を使いますか？ | ここから S3 の鍵までは、S3 互換ストレージを選んだ場合だけ |
| バケット名 | |
| S3 API のエンドポイント | バケット名は含めない。R2 では `https://<アカウント ID>.r2.cloudflarestorage.com` |
| リージョン | R2 では `auto` |
| ファイルの配信 URL のベース | R2 では必須（カスタムドメインか `r2.dev` の URL）。ほかは空にすると、エンドポイントとバケット名から組み立てる |
| アクセスキー ID / シークレットアクセスキー | Workers Secret に登録する |
| Google OAuth クライアント ID / シークレット | §2.3 の 4 の値。Workers Secret に登録する |
| Google Picker 用のブラウザ API キー | §2.3 の 5 の値 |
| Google Cloud のプロジェクト番号 | §2.3 の 6 の値 |
| Auth0 のドメイン / Client ID | Auth0 でログインさせる場合だけ。Client ID はドメインを入力したときに尋ねる |
| キャッシュ TTL（秒） | 60〜86400。既定は 1800。シートを直接編集した内容が API に反映されるまでの時間の目安になる |
| API からのシート作成を許可しますか？ | 許可すると、存在しないクラスへの保存でシートが作られる。既定は許可 |
| API からのカラム追加を許可しますか？ | 許可すると、新しいフィールドの保存でカラムが増える。既定は許可 |
| メールの送信元アドレス | パスワードリセットとメール確認を使う場合だけ。事前のドメイン登録は [デプロイガイド](deploy.md) を参照 |
| メールに表示するアプリ名 | 空なら `SheetDB` |
| API の公開 URL | メール内のリンクに使う。`https://<ホスト名>/parse` のように、ベースパスまで含める |
| ログインにメールアドレスの確認を必須にしますか？ | 送信元と公開 URL の両方を入力したときだけ尋ねる |

### 3.2 実行される処理

すべての質問に答えると、次の順に進む。

1. D1 データベース `<Worker 名>-db` を作る。
2. `packages/server/wrangler.toml` の `database_id` と、レート制限の `namespace_id` を書き換える。
3. D1 のマイグレーションを適用する。
4. 答えた設定を D1 に書き込む。
5. Application ID、マスターキー、設定の暗号鍵を生成し、ほかの Secret と一緒に登録する。
6. Worker をデプロイする。
7. ブラウザで Google 連携の画面を開き、完了を最大 30 分待つ（§4）。
8. エンドポイント、Application ID、マスターキーを表示する。
9. 任意で、自動デプロイ用の secrets を GitHub Actions に登録する（[デプロイガイド](deploy.md) §2、§12）。

**Application ID とマスターキーは、後から読み出せない。** 表示されたら、その場でパスワードマネージャーなどに保管する。マスターキーは ACL を無視できるため、クライアントアプリには入れない。

### 3.3 質問に答えずに実行する

CI などでは `--yes` を付け、フラグか環境変数で値を渡す。同じ項目では、フラグ、環境変数、既存の設定ファイル、既定値の順に優先する。

```bash
# 秘匿情報は CI のシークレット機能から、次の環境変数に渡しておく
#   SHEETDB_MASTER_KEY / SHEETDB_GOOGLE_CLIENT_SECRET
#   SHEETDB_S3_ACCESS_KEY_ID / SHEETDB_S3_SECRET_ACCESS_KEY（S3 互換の場合）
npx sheetdb@latest init --yes \
  --project-name "My App" \
  --worker-name my-app \
  --storage-provider google_drive \
  --google-client-id "<クライアント ID>" \
  --google-api-key "<API キー>" \
  --google-project-number "<プロジェクト番号>"
```

- 秘匿情報を渡すフラグは無い。環境変数だけで渡す。
- `SHEETDB_MASTER_KEY` は、マスターキーが未登録なら必須。CI のログに残さないよう、`--yes` では生成しない。`openssl rand -hex 32` などで作り、保管してから渡す。
- Application ID は `--yes` でも生成し、出力に表示する。
- `sheetdb.config.json` が既にあれば、`--force` も付ける。
- カスタムドメインに既存の DNS レコードや他の Worker の割り当てがあると、**確認なしで置き換えられる**。
- Google 連携は行わず、デプロイで終わる。続けて §4.2 の方法で連携する。

すべてのフラグと環境変数は `npx sheetdb@latest --help` で確認できる。

## 4. Google と連携する

### 4.1 ブラウザで設定する

`sheetdb init` がブラウザで `https://<ホスト名>/setup?token=...` を開く。開けない場合は、表示された URL を自分で開く。トークンを含むので、URL は他人に渡さない。

画面では次の順に進む。

1. **Google でログイン**: アクセスを許可する。スコープは `drive.file` なので、SheetDB が触れるのは、選んだファイルと SheetDB が作ったファイルだけになる。
2. **スプレッドシートを選ぶ**: データを保存するスプレッドシートを選ぶ。ログインしたアカウントで編集できるものに限る。
3. **フォルダを選ぶ**: ファイルの保存先が Google Drive の場合だけ、保存先のフォルダを選ぶ。
4. **既定シートの作成**: `_Users`、`_Groups`、`_Files` が自動で作られる。同じ名前のシートがあれば、足りないカラムだけが加わり、データ行は変わらない。

「セットアップが完了しました」と表示されれば終わり。トークンは無効になり、CLI に接続情報が表示される。途中で失敗しても、30 分の期限内なら画面の案内からやり直せる。

### 4.2 後から連携する、またはやり直す

`--yes` で実行した場合、期限が切れた場合、Google アカウントやスプレッドシートを変える場合は、次のどちらかで行う。

- 対話モードで `sheetdb init` をもう一度実行する。「ブラウザで Google 連携を行いますか？」に「はい」と答え、Application ID とマスターキーを入力する。再デプロイも行われる。
- デプロイせずに連携だけを行うなら、次のコマンドでトークンを発行し、`https://<ホスト名>/setup?token=<token>` を開く。

```bash
read -rs MASTER_KEY
printf 'X-Parse-Master-Key: %s\n' "$MASTER_KEY" |
  curl -X POST "https://<ホスト名>/parse/_sheetdb/setup/token" \
    -H "X-Parse-Application-Id: <Application ID>" \
    -H @-
unset MASTER_KEY
```

マスターキーがシェルの履歴やプロセスの一覧に残らないよう、`read` で入力し、標準入力から `curl` に渡している。応答の `token` は 30 分間有効で、発行し直すと以前のトークンは無効になる。

設定 `require_rest_api_key` を true にしている場合、CLI からはトークンを発行できない。[デプロイガイド](deploy.md) の §3.5 にある、REST API キーを含むコマンドを使う。

別の Google アカウントでログインすると、その時点で以前の認証情報が置き換わる。スプレッドシートを選び終えるまで、API がエラーになることがある。スプレッドシートを変えても、以前のものの内容は変わらない。

## 5. 動作を確認する

```bash
curl "https://<ホスト名>/health"

curl -X POST "https://<ホスト名>/parse/classes/Todo" \
  -H "X-Parse-Application-Id: <Application ID>" \
  -H "Content-Type: application/json" \
  -d '{"title":"牛乳を買う"}'
```

1 つ目が `{"status":"ok"}` を返せば、Worker は動いている。`/health` は D1 や Google への接続を確認しない。2 つ目が `objectId` と `createdAt` を返し、スプレッドシートに `Todo` シートができれば、連携も動いている。

API からのシート作成を禁止した場合、`Todo` シートが無ければ 2 つ目はコード 141 で失敗する。既にあるシートの名前とカラムに置き換えて試す。シートが無ければ、スプレッドシートに `Todo` シートを手で作り、1 行目に `title` と書いてから実行する。

シートを直接編集した内容は、キャッシュの期限が切れるまで API に反映されない。すぐに反映するには、マスターキーを付けて `POST /parse/_sheetdb/cache/invalidate` を呼ぶ。

API の仕様は `https://<ホスト名>/docs` で見られる。

## 6. `init` を再実行する

途中で失敗したときや、設定を変えるときは、同じコマンドをもう一度実行する。

- `sheetdb.config.json` があれば、現在の値を初期値にして更新するかを確認する。
- 作成済みの D1 は作り直さない。
- 登録済みの Secret は、空のまま Enter を押せば変わらない。`--yes` では環境変数を省略する。
- `SHEETDB_MASTER_KEY` を渡すと、マスターキーがその値に置き換わる。
- Worker 名を変えると別の Worker になり、D1 と Secret も新しく作られる。前の Worker と D1 は残る。
- CLI が扱う設定は、毎回 `sheetdb.config.json` の内容で D1 に書き込まれる。ファイルから消した項目は D1 からも消え、既定値に戻る。SQL で直接変えた値も、次の実行で上書きされる。
- Google 連携は、やり直すかどうかを選べる（§4.2）。

カスタムドメインなどでホスト名を変えたら、Google のリダイレクト URI、API キーの HTTP リファラー、設定 `public_url`、クライアントの接続先も変える。

## 7. 値の保存場所

| 場所 | 入るもの |
|---|---|
| Workers Secret | `APPLICATION_ID`、`MASTER_KEY`、`CONFIG_ENCRYPTION_KEY`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`、`REST_API_KEY`（任意。CLI では登録しない） |
| D1 の `configs` | Google のリフレッシュトークン（`CONFIG_ENCRYPTION_KEY` で暗号化）、スプレッドシートの ID、キャッシュ TTL などの設定 |
| `sheetdb.config.json` | プロジェクト名、Worker 名、D1 の ID、URL、秘匿でない設定、登録済みの Secret の**名前** |
| `packages/server/wrangler.toml` | D1 の ID、レート制限の `namespace_id` |

`sheetdb.config.json` に秘匿情報の値は入らない。`google_api_key` は入るが、ブラウザに公開される値なので、§2.3 の制限で保護する。

## 8. うまくいかないとき

| 症状 | 原因と対処 |
|---|---|
| Secret の登録で `10063` のエラーになる | アカウントに `workers.dev` のサブドメインが無い。[登録画面](https://dash.cloudflare.com/?to=/:account/workers/onboarding) で登録して再実行する。未登録のキーは生成し直されるので、前回表示された値は使わない |
| `Cloudflare にログインしていません` | `pnpm --filter @sheetdb/server exec wrangler login` を実行する |
| `利用できる Cloudflare アカウントが複数あります` | 表示された ID を環境変数 `CLOUDFLARE_ACCOUNT_ID` に設定する |
| D1 データベースを作成できない（同名のものがある） | 既存の D1 を使うなら、`sheetdb.config.json` に `d1DatabaseId` として ID を書く。使わないなら Worker 名を変える |
| `/setup` が 410 を返す | トークンが違うか、30 分の期限が切れているか、セットアップが完了している。やり直すには §4.2 で発行し直す |
| `/setup` や API が 429 を返す | 1 分あたり 600 リクエストの上限を超えた。API は、有効なセッションがあればセッションごと、無ければ IP アドレスごとに数える。マスターキー付きの API のリクエストは数えない。`/setup` は常に IP アドレスごとに数え、その枠は API と共有する。1 分ほど待つ |
| Google の画面で `redirect_uri_mismatch` になる | OAuth クライアントのリダイレクト URI が、開いているホスト名の `https://<ホスト名>/setup/oauth/callback` と一致していない |
| 「Google Picker の設定が不足しています」 | 表示されたキーが D1 に無い。`sheetdb init` を再実行して値を入力する |
| 「既定シートを準備できませんでした」 | 理由が表示されたら、スプレッドシートの内容を直す。見出しの無い `_Users` などのシートにデータがある場合や、同じ名前のカラムが 2 つある場合に起きる。直したら選択からやり直す |
| Picker が開かない、または API キーのエラーになる | API キーの HTTP リファラーに §2.3 の 2 つがあるか、Google Picker API が有効かを確認する。広告ブロックなどの拡張機能も無効にする |
| 「選択したファイルを使えません」 | 編集できるファイルかを確認する。プロジェクト番号が OAuth クライアントと同じプロジェクトのものか、§2.3 の 3 つの API が有効かも確認する |
| しばらくして API がコード 1 のエラーを返すようになった | OAuth 同意画面が「テスト」のままだと 7 日で連携が切れる。「本番環境」に公開し、§4.2 で連携をやり直す |
| API が 403（コード 119、`unauthorized`）を返す | Application ID かマスターキーが違う。設定 `require_rest_api_key` を true にした場合は、REST API キーも確認する |

原因がわからないときは、Worker のログを見る。過去のログを読む方法は `docs/deploy.md` §8 を参照。

```bash
pnpm --filter @sheetdb/server exec wrangler tail my-app
```
