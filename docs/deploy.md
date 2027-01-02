# SheetDB デプロイガイド

SheetDB を自分の Cloudflare アカウントにデプロイし、運用するための手順。仕様は [design.md](design.md) を正とする。

コマンドは、特に断りがなければリポジトリのルートで実行する。wrangler は `packages/server` が依存するものを次の形で使う。

```bash
pnpm --filter @sheetdb/server exec wrangler <サブコマンド>
```

例に出てくる `my-app`（Worker 名）、`example.com`、`api.example.com` は、自分の値に置き換える。

## 1. 前提

- Cloudflare アカウント。`workers.dev` のサブドメインを登録しておく（[登録画面](https://dash.cloudflare.com/?to=/:account/workers/onboarding)）。無いと最初の Secret の登録で失敗する。
- Node.js 24 以上と pnpm（バージョンはルートの `package.json` の `packageManager` に従う）。
- Google Cloud の OAuth クライアント（ID とシークレット）、Google Picker 用のブラウザ API キー、プロジェクト番号。作成手順は `sheetdb init` が表示する。リダイレクト URI は `https://<ホスト名>/setup/oauth/callback`。
- 使う場合だけ: Cloudflare で DNS を管理しているドメイン（カスタムドメイン、メール送信）、S3 互換ストレージ。

リポジトリを取得し、Cloudflare にログインする。

```bash
git clone https://github.com/goofmint/sheet-db.git
cd sheet-db
pnpm install --frozen-lockfile
pnpm --filter @sheetdb/server exec wrangler login
pnpm --filter @sheetdb/server exec wrangler whoami
```

`whoami` に複数のアカウントが表示されたら、使うアカウントの ID を環境変数 `CLOUDFLARE_ACCOUNT_ID` に設定する。CI などブラウザを使えない環境では、`wrangler login` の代わりに環境変数 `CLOUDFLARE_API_TOKEN` を使う。

## 2. CLI でデプロイする（推奨）

§1 で取得したリポジトリの中で、npm パッケージ `sheetdb` を実行する。Worker 本体はパッケージに含まれないため、リポジトリの外では動かない。

```bash
npx sheetdb@latest init
```

リポジトリのソースから動かす場合（未公開の変更を試すときなど）は、`npx sheetdb@latest` の代わりにビルドした CLI を使う。

```bash
pnpm --filter sheetdb run build
node packages/cli/dist/index.js init
```

質問に答えると、次の順に実行される（設計 §8.1.3）。

1. D1 データベース `<Worker 名>-db` を作成する。
2. `packages/server/wrangler.toml` の `database_id` と `RATE_LIMITER` の `namespace_id` を書き換える。
3. D1 のマイグレーションを適用する。
4. `sheetdb.config.json` の `settings` を D1 の `configs` に書き込む。
5. Secret を登録する。Application ID とマスターキーは、生成したときに表示される。**後から読み出せないため、その場でパスワードマネージャーなどに保管する。**
6. Worker をデプロイする。

結果は `sheetdb.config.json` に保存される。途中で失敗したら、原因を直して同じコマンドを再実行すると、済んだ作成を繰り返さずに続ける。

### 質問に答えずに実行する

`--yes` を付けると、フラグと環境変数（`SHEETDB_*`）の値を使う。一覧は `npx sheetdb@latest --help` で確認できる。

- 秘匿情報はフラグでは渡せない。環境変数だけで渡す。
- `SHEETDB_MASTER_KEY` は必須（登録済みの場合を除く）。出力が CI のログに残るため、`--yes` ではマスターキーを生成しない。`openssl rand -hex 32` などで作り、保管してから渡す。
- 初回は、プロジェクト名（`SHEETDB_PROJECT_NAME`）と Google の 4 つの値（`SHEETDB_GOOGLE_CLIENT_ID`、`SHEETDB_GOOGLE_CLIENT_SECRET`、`SHEETDB_GOOGLE_API_KEY`、`SHEETDB_GOOGLE_PROJECT_NUMBER`）も必須。
- ファイルの保存先の既定は S3 互換ストレージ（`s3`）で、バケット、エンドポイント、鍵（`SHEETDB_S3_*`）が必須になる。R2 では配信 URL、R2 以外ではリージョンも要る。使わない場合は `SHEETDB_STORAGE_PROVIDER=google_drive` を指定する。
- 既に `sheetdb.config.json` があるときは `--force` も付ける。
- カスタムドメインに既存の DNS レコードや他の Worker の割り当てがあると、**確認なしで置き換えられる**（§4）。

CI では、これらの値を CI のシークレット機能から環境変数に渡す。

### デプロイ後

```bash
curl https://<ホスト名>/health
```

`{"status":"ok"}` が返れば Worker は動いている。`/health` は D1 や Google への接続を確認しない。

### Google 連携

API を使うには、続けてブラウザで Google 連携を行う（設計 §8.2）。対話モードの CLI は、デプロイの後にワンタイムのセットアップトークンを発行し、`https://<ホスト名>/setup?token=...` をブラウザで開いて完了を待つ。ブラウザを開けないときは URL を表示する。`--yes` では開かないため、対話モードで `init` をもう一度実行するか、§3.5 の `curl` でトークンを発行して自分で開く。設定 `require_rest_api_key` を true にしている場合、CLI は REST API キーを送らないためトークンを発行できない（403 になる）。§3.5 の REST API キーを含む `curl` を使う。

画面では次の順に進む。

1. Google にログインし、アクセスを許可する。スコープは `drive.file` で、SheetDB が触れるのは、選んだファイルと SheetDB が作ったファイルだけになる。
2. Google Picker でスプレッドシートを選ぶ。ファイルの保存先を Google Drive にした場合は、保存先のフォルダも選ぶ。
3. `_Users`、`_Groups`、`_Files` のシートが無ければ作られる。既にあれば、足りないカラムだけが追加される。
4. セットアップトークンが失効し、完了が表示される。

トークンの有効期間は 30 分。無効か期限切れの場合、`/setup` は 410 を返す。期限が切れたときや連携をやり直すときも、同じ方法でトークンを発行し直す。

### GitHub Actions の secrets を登録する（任意）

GitHub Actions から自動でデプロイする（§12）には、リポジトリの Actions secrets に `CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID` が要る。対話モードの CLI は、最後にこの 2 つを登録するかを尋ねる（設計 §8.1.5）。自動デプロイを使わないなら「いいえ」でよい。

条件は、[GitHub CLI](https://cli.github.com/)（`gh` 2.57 以降）にログイン済み（`gh auth login`）で、コマンドを実行したディレクトリの git リポジトリに GitHub の remote があること。登録先は自分のリポジトリかフォークになるよう、表示される名前を確かめる。

「はい」と答えたら、§12 の「API トークンを作る」に従ってトークンを作り、入力欄に貼り付ける。ユーザー所有のトークン（[My Profile の API Tokens](https://dash.cloudflare.com/profile/api-tokens)）でも、アカウント所有のトークンでもよい。

CLI はトークンが有効なことを確かめてから登録する。権限が足りるかは確かめない。トークンは画面にも `sheetdb.config.json` にも残らない。

登録済みなら、次の実行からは尋ねない。トークンを交換するときなど、登録し直すには次のように実行する。

```bash
npx sheetdb@latest init --github-actions-secrets true
```

`gh` を使えない場合や手で登録する場合は、次のコマンドを実行して入力欄に値を貼り付けるか、GitHub のリポジトリの「Settings」→「Secrets and variables」→「Actions」で登録する。

```bash
gh secret set CLOUDFLARE_API_TOKEN --repo github.com/<owner>/<repo>
gh secret set CLOUDFLARE_ACCOUNT_ID --repo github.com/<owner>/<repo>
```

## 3. 手動でデプロイする

CLI を使わない場合の手順。CLI と同じ構成になる。

### 3.1 D1 を作成する

```bash
pnpm --filter @sheetdb/server exec wrangler d1 create my-app-db --update-config=false
```

表示された `database_id` を、`packages/server/wrangler.toml` の `binding = "DB"` のブロックに書く。`binding`、`database_name`、`migrations_dir` は変えなくてよい（`database_name` が実際の名前と違っていても、接続先は `database_id` で決まる）。

同じファイルの `RATE_LIMITER` の `namespace_id` も変える（§7）。

`database_id` と `namespace_id` は `キー = "値"` の形で 1 行に書く。ほかの書き方にすると、後で `sheetdb init` を使うときに書き換えられずエラーになる。

### 3.2 マイグレーションを適用する

```bash
pnpm --filter @sheetdb/server exec wrangler d1 migrations apply DB --remote
```

`--remote` を忘れると、手元のローカル D1 に適用される。

### 3.3 Secret を登録する

Secret ごとに次のコマンドを実行し、入力欄に値を貼り付ける。値を引数や `echo` で渡すと、シェルの履歴に残る。

```bash
pnpm --filter @sheetdb/server exec wrangler secret put MASTER_KEY --name my-app
```

最初の 1 件では Worker がまだ無いため、作成してよいか尋ねられる。

| Secret | 必要な場合 | 値 |
|---|---|---|
| `APPLICATION_ID` | 必須 | クライアントが送る Application ID。`openssl rand -hex 16` などで作る |
| `MASTER_KEY` | 必須 | ACL を無視できる管理用のキー。`openssl rand -hex 32` などで作る |
| `CONFIG_ENCRYPTION_KEY` | 必須 | D1 に保存するリフレッシュトークンの暗号鍵。`openssl rand -base64 32` で作る（32 バイトの Base64 以外は使えない） |
| `GOOGLE_CLIENT_ID` | 必須 | Google OAuth のクライアント ID |
| `GOOGLE_CLIENT_SECRET` | 必須 | Google OAuth のクライアントシークレット |
| `REST_API_KEY` | 設定 `require_rest_api_key` を true にする場合 | REST API キー |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | ファイルを S3 互換ストレージに保存する場合 | 対象バケットの読み書きだけを許可した鍵（R2 は設計 §7） |

`MASTER_KEY` と `CONFIG_ENCRYPTION_KEY` は、登録後に読み出せない。登録前に保管しておく。`CONFIG_ENCRYPTION_KEY` を変えると、保存済みのリフレッシュトークンを復号できなくなり、Google 連携をやり直すことになる。

登録済みの Secret の名前は `wrangler secret list --name my-app` で確認できる。

### 3.4 デプロイする

```bash
# workers.dev で公開する
pnpm --filter @sheetdb/server exec wrangler deploy --name my-app

# カスタムドメインで公開する
pnpm --filter @sheetdb/server exec wrangler deploy --name my-app --domain api.example.com
```

`--name` は Secret の登録と同じ値にする。違う名前にすると、Secret の無い別の Worker ができる。送信前に構成だけを確かめるには `--dry-run` を付ける。

### 3.5 設定を書き込み、Google 連携を行う

画面を開く前に、次の設定を「設定値を変更する」の SQL で D1 に書く。ほかに変えたい設定（設計 §8.3）もここで書く。

Google Picker に渡す値（必須）:

- `google_api_key`: Google Picker 用のブラウザ API キー
- `google_project_number`: Google Cloud のプロジェクト番号

ファイルの保存先（ファイルを扱うなら必須。設定しないとアップロードできない）:

- **S3 互換ストレージ**（既定）: `s3_endpoint`、`s3_bucket`、`s3_region` と、Secret の `S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`（§3.3）。R2 では `s3_public_base_url` も必須で、`s3_region` は `auto` にする（設計 §7）。
- **Google Drive**: `storage_provider` を `google_drive` にする。保存先のフォルダは、この後の画面で選ぶ。

続けて、セットアップトークンを発行する。Application ID とマスターキーは、シェルの履歴とプロセス一覧に残らないよう、`read` で 1 つずつ入力して標準入力から渡す（入力は画面に表示されない）。

```bash
read -rs APPLICATION_ID
read -rs MASTER_KEY
printf 'X-Parse-Application-Id: %s\nX-Parse-Master-Key: %s\n' "$APPLICATION_ID" "$MASTER_KEY" |
  curl -X POST "https://<ホスト名>/parse/_sheetdb/setup/token" \
    -H @-
unset APPLICATION_ID MASTER_KEY
```

設定 `require_rest_api_key` を true にしている場合は、REST API キーも同じ方法で渡す。

```bash
read -rs APPLICATION_ID
read -rs MASTER_KEY
read -rs REST_API_KEY
printf 'X-Parse-Application-Id: %s\nX-Parse-Master-Key: %s\nX-Parse-REST-API-Key: %s\n' "$APPLICATION_ID" "$MASTER_KEY" "$REST_API_KEY" |
  curl -X POST "https://<ホスト名>/parse/_sheetdb/setup/token" \
    -H @-
unset APPLICATION_ID MASTER_KEY REST_API_KEY
```

返された `token` を付けて `https://<ホスト名>/setup?token=<token>` をブラウザで開き、§2 の「Google 連携」の手順に従う。発行し直すと、以前のトークンは無効になる。

### 複数の環境を使う場合

`wrangler.toml` に `[env.production]` は作らない。D1 などのバインディングは名前付き環境に引き継がれず、CLI もトップレベルの設定だけを書き換える。検証用と本番用を分けるには、作業ディレクトリ（クローン）を分け、それぞれで Worker 名、D1、`namespace_id` を別にする。1 つの `wrangler.toml` を使い回すと、`--name` だけを変えても同じ D1 に接続してしまう。

### 設定値を変更する

Secret 以外の設定（設計 §8.3）は D1 の `configs` に保存する。

**CLI を使う場合**は、`init` を再実行して回答を変える。`sheetdb.config.json` の `settings` を編集してから再実行してもよい。CLI は実行のたびに `settings` を D1 に書き込む。設定ファイルを正とするため、`settings` に書けるキー（設計 §8.1.1）のうちファイルに無いものは D1 から削除される。これらのキーを SQL で変えると、次の実行で元に戻るか消える。

**手動の場合**と、`rate_limit_enabled` や `require_rest_api_key` のように `settings` に書けないキーは、D1 に直接書く。

```bash
pnpm --filter @sheetdb/server exec wrangler d1 execute DB --remote --command \
  "INSERT INTO configs (key, value, created_at, updated_at)
   VALUES ('cache_ttl_seconds', '1800', unixepoch(), unixepoch())
   ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
```

値の形式は設計 §8.3 の「値の保存形式」に従う。不正な値を書くと、その設定を使う処理がエラーになる。`google_refresh_token` は暗号化して保存するため、この方法では書けない。

## 4. カスタムドメイン

条件は次の 2 つ。

- ドメイン（ゾーン）が、デプロイ先と同じ Cloudflare アカウントで有効になっている。
- 使うホスト名を他の用途で使っていない。

DNS レコードと証明書は、デプロイ時に Cloudflare が作成する。手で DNS レコードを追加する必要は無い。証明書の発行までしばらく接続できないことがある。ホスト名は、証明書の透明性ログ（CT ログ）で公開される。

指定する場所は 1 つだけにする。

- **CLI**: 「カスタムドメイン」の質問に答えるか、`--custom-domain api.example.com`（環境変数は `SHEETDB_CUSTOM_DOMAIN`）を付ける。CLI が `wrangler deploy --domain` に渡す。
- **手動**: `wrangler deploy` に `--domain api.example.com` を付ける。**毎回付ける**（下の注意を参照）。
- **`wrangler.toml` に書く**: CLI を使わず、フラグの付け忘れを避けたい場合は、`[[routes]]` のコメントを外す。

  ```toml
  [[routes]]
  pattern = "api.example.com"
  custom_domain = true
  ```

  `--domain` はこの設定を置き換えず、追加する。CLI を使う場合は書かない。CLI でカスタムドメインを指定せずにこの設定だけを書くと、`workers.dev` の URL が無効になり、CLI は公開 URL を取得できずエラーになる。

注意:

- 既存の DNS レコードや他の Worker の割り当てがあると、端末での実行では wrangler が置き換えてよいか確認する。CLI の `--yes` や CI では、確認なしで置き換える。
- カスタムドメインを指定してデプロイすると、`workers.dev` の URL は既定で無効になる。両方を使うには、`wrangler.toml` の最初のテーブル（`[[d1_databases]]`）より前に `workers_dev = true` を書く。
- 指定を外してデプロイしても、割り当て済みのカスタムドメインは残り、`workers.dev` の URL が有効になる。外すには、ダッシュボードの Worker の「Settings」→「Domains & Routes」で削除する。
- ホスト名を変えたら、Google の OAuth クライアントのリダイレクト URI、API キーの HTTP リファラー、設定 `public_url`、クライアントの接続先も変える。

## 5. Cron Trigger（任意）

有効にすると、期限が近いキャッシュを先に更新し、期限切れのセッションとメールトークン、保持期間を過ぎたログを削除する（設計 §5.2）。既定では無効で、無効でも API は正しく動く。保持期間を過ぎたログは、Cron が無効でもログの保存に合わせて削除される（§8）。

有効にするには、`packages/server/wrangler.toml` の末尾にある次の 2 行のコメントを外してデプロイする。反映まで最長 15 分かかる。

```toml
[triggers]
crons = ["*/5 * * * *"]
```

無効に戻すには、行を消さずに `crons = []` としてデプロイする。行を消すかコメントに戻すだけでは、登録済みの Cron が残る。

### Sheets API のクォータへの影響

一度でも読まれたシートは、その後使われなくても更新され続ける。5 分間隔の場合、シート 1 枚あたりの再取得の頻度は次のとおり。

| `cache_ttl_seconds` | 再取得の間隔 | 1 日あたりの回数（1 枚） |
|---|---|---|
| 1800（既定） | 25〜30 分 | 約 48〜58 回 |
| 600 | 5〜10 分 | 約 144〜288 回 |
| 300 以下 | 5 分（毎回） | 288 回 |

- 1 回の実行で再取得を始めるのは最大 10 枚。残りは次の実行に回る。
- Sheets API の読み取りの上限は、既定で 1 分あたり、プロジェクトごとに 300 回、ユーザーごとに 60 回。SheetDB は連携した 1 つの Google アカウントで呼び出すため、ユーザーごとの上限が先に効く。実際の値は Google Cloud コンソールの「割り当て」で確認する。書き込みのときのシートの読み取りも同じ枠を使う。
- シートが多いか TTL が短い場合は、Cron を使わないか、TTL を長くする。
- Cron の間隔を 5 分より長くすると、更新の対象になる前に期限が切れるシートが出る。

## 6. メール送信（任意）

パスワードリセットとメール確認には、Cloudflare Email Service の Email Sending を使う（設計 §6.3）。

1. 送信元のドメインを Email Sending に登録する。ドメインの DNS は Cloudflare で管理している必要がある。ダッシュボードの「Compute」→「Email Service」→「Email Sending」→「Onboard Domain」で選ぶか、次を実行する。

   ```bash
   pnpm --filter @sheetdb/server exec wrangler email sending enable example.com
   ```

2. MX、SPF、DKIM、DMARC のレコードが追加され、設定済みになったことを「Email Sending」→「Settings」で確認する。通常は 5〜15 分で反映される。DMARC レコードが無いドメインには `p=reject` のレコードが追加されるため、**同じドメインから他のサービスでメールを送っている場合は、そのサービスの SPF / DKIM を先に確認する**。影響を避けるには `mail.example.com` のようなサブドメインを登録する。
3. 次の設定を保存する。CLI では `settings` に、手動では SQL で書く（§3 の「設定値を変更する」）。

   | キー | 値の例 | 内容 |
   |---|---|---|
   | `email_from` | `noreply@example.com` | 登録したドメインのアドレス。表示名は付けない |
   | `app_name` | `My App` | 送信元の表示名と本文に使う名前 |
   | `public_url` | `https://api.example.com/parse` | メール内のリンクのベース。API のベースパスまで含める |
   | `verify_user_emails` | `true` | ログインにメール確認を必須にする場合だけ。上の 3 つを設定し、届くことを確かめてから true にする |

Workers の無料プランでは、アカウントで検証済みの宛先にしか送れない。一般の利用者に送るには Workers Paid プランが必要になる。

## 7. レート制限の `namespace_id`

`[[ratelimits]]` の `namespace_id` は、Cloudflare アカウント内で一意な正の整数（文字列）にする。同じ値を使う Worker とは、カウンターを共有してしまう。

- CLI は Worker 名から決めた値に自動で書き換える。手で変えた値も、再実行すると上書きされる。
- 手動の場合は、リポジトリの仮の値 `1001` を、同じアカウントのほかの Worker と重ならない値に変える。
- 上限（`limit`）を変えるにもデプロイが必要。`period` を変えるときは `packages/server/src/middleware/rate-limit.ts` の `RATE_LIMIT_PERIOD_SECONDS` も合わせる。
- 一時的に止めるには、設定 `rate_limit_enabled` を SQL で `false` にする（§3 の「設定値を変更する」）。デプロイは要らない。

## 8. ログ

ログは 1 件 1 行の JSON で出力される（項目とイベントは設計 §10）。動作中のログは次のコマンドで見られる。

```bash
pnpm --filter @sheetdb/server exec wrangler tail my-app
```

同じ内容が D1 の `logs` テーブルに保存される（設計 §10.5）。Workers Logs は使わない（以前に `wrangler.toml` の `[observability]` を有効にした場合は、`enabled = false` にしてデプロイする）。後から読む方法は 2 つある。

- **API**: マスターキーを付けて `GET /scriptlog` を呼ぶ。`level=error` は `warn` と `error` だけを返す。`size`、`from`、`until`、`order` でも絞れる。マスターキーは入力欄に貼り付け、コマンドの履歴に残さない。

  ```bash
  read -rs MASTER_KEY
  curl -s -H "X-Parse-Application-Id: <Application ID>" -H @- \
    "https://api.example.com/parse/scriptlog?level=error&size=50" <<< "X-Parse-Master-Key: $MASTER_KEY"
  ```

- **SQL**: D1 を直接読む。特定の要求のログは、応答の `X-Request-Id` ヘッダーの値を `request_id` に指定して探す。

  ```bash
  pnpm --filter @sheetdb/server exec wrangler d1 execute DB --remote --command \
    "SELECT datetime(ts / 1000, 'unixepoch') AS time, level, event, request_id, fields FROM logs ORDER BY ts DESC LIMIT 50"
  ```

保持期間は設定 `log_retention_days`（既定 7 日、1〜90）で、SQL で変える（§3 の「設定値を変更する」）。保持期間を過ぎたログは、新しいログを保存するときに自動で削除される（設計 §10.5）。Cron Trigger（§5）は要らない。

自動の削除は、Worker のインスタンスごとに 60 分に 1 回、1000 行までなので、古いログが多いと消し終わるまで時間がかかる。Cron Trigger を有効にすると、実行のたびに 1000 行まで追加で削除する。すぐに消すには、次のコマンドを実行する。`<日数>` は、残す日数（`log_retention_days` と同じ値。変えていなければ 7）に置き換える。

```bash
pnpm --filter @sheetdb/server exec wrangler d1 execute DB --remote --command \
  "DELETE FROM logs WHERE ts < (unixepoch() - <日数> * 86400) * 1000"
```

ログは 1 件ごとに D1 の書き込みと容量を使う。多い場合は、設定 `log_level` を `warn` か `error` にする。

## 9. 更新（再デプロイ）

main への push で自動的に再デプロイするには、§12 の GitHub Actions を使う。手元で行う場合は次のとおり。

```bash
git pull
pnpm install --frozen-lockfile
```

`packages/server/wrangler.toml` にはデプロイ時の変更が入っている。先に自分のブランチかフォークにコミットしておき、`git pull` で競合したら、`database_id`、`namespace_id` と、自分で有効にした設定を残す。

その後、CLI か手動のどちらか、最初と同じ方法でデプロイする。

- **CLI**: `init` を再実行し、既存の設定ファイルの更新を選ぶ。D1 は作り直さず、入力しなかった登録済みの Secret は変えない。`settings` は毎回 D1 に書き込まれる。Google 連携をやり直すかは、最後に尋ねられる。

  ```bash
  npx sheetdb@latest init
  ```

- **手動**: マイグレーション、デプロイの順に実行する。

  ```bash
  pnpm --filter @sheetdb/server exec wrangler d1 migrations apply DB --remote
  pnpm --filter @sheetdb/server exec wrangler deploy --name my-app --domain api.example.com
  ```

  カスタムドメインを使っていなければ `--domain` は付けない。

Worker 名を変えると別の Worker になり、前の Worker と D1 は残る。Secret は引き継がれないため、登録し直す。D1 の扱いは方法によって異なる。

- CLI は新しい D1 を作る。
- 手動で `--name` だけを変えると、`database_id` が同じなので前の Worker と同じ D1 に接続する。分けるには、D1 を新しく作って `database_id` を書き換える（§3.1）。

Secret だけを変えるときは `wrangler secret put` を使う。登録するとすぐに反映され、デプロイし直す必要は無い。

## 10. ロールバック

直前のバージョンに戻す。

```bash
pnpm --filter @sheetdb/server exec wrangler deployments list --name my-app
pnpm --filter @sheetdb/server exec wrangler rollback <バージョン ID> --name my-app
```

戻るのは Worker のコード、バインディング、Secret だけで、次の点に注意する。

- **Secret**: そのバージョンの時点の値に戻る。変わる Secret があれば wrangler が確認する。**漏えいして交換した鍵がある場合は、交換前のバージョンに `rollback` で戻さない。** 古い鍵が再び有効になる。代わりに、戻したい時点のコードを取り出してデプロイする。`wrangler deploy` は登録済みの Secret を変えない。

  ```bash
  git switch --detach <戻したいコミット>
  pnpm install --frozen-lockfile
  # wrangler.toml の database_id と namespace_id が本番の値であることを確かめてから実行する
  pnpm --filter @sheetdb/server exec wrangler deploy --name my-app --domain api.example.com
  ```

- **D1**: マイグレーションは戻らない。取り消し用のマイグレーションも無い。古いコードが新しいスキーマで動かない場合は、ロールバックせずに修正版をデプロイする。
- **D1 のデータ**: 戻らない。誤って壊した場合は、下の「D1 を過去の時点に戻す」を使う。
- **Durable Object**: クラスの追加や削除（`[[migrations]]`）をまたいで戻すことはできない。
- **スプレッドシート**: データの正本であり、ロールバックの影響を受けない。戻すには Google スプレッドシートの変更履歴を使う。
- **カスタムドメインと Cron**: バージョンに含まれないため、戻らない。`wrangler.toml` を直してデプロイする。

### D1 を過去の時点に戻す

Time Travel で、無料プランは 7 日、有料プランは 30 日以内の時点に戻せる。設定、セッション、メールトークン、キャッシュ、ログのすべてがその時点に戻り、それ以降の変更は失われる。ログアウトやパスワードの変更で失効したセッションと、使用済みのメールトークンも復活するため、API を止めた状態で復元し、それらを消してから再開する。

1. API を止める。`APPLICATION_ID` を一時的な値に変えると、クライアントからの API とメール内のリンクがすべて拒否される。元の値は再開に使うため、手元にあることを先に確かめる。一時的な値は手順 5 で使うことがあるので控え、ほかの人に知らせない。

   ```bash
   openssl rand -hex 16   # 表示された値を次のコマンドの入力欄に貼り付ける
   pnpm --filter @sheetdb/server exec wrangler secret put APPLICATION_ID --name my-app
   ```

   クライアントから接続し、拒否されることを確かめてから次に進む。

2. 復元する。`<日時>` は問題が起きる直前の時刻に置き換える。`2026-01-31T09:00:00+09:00` のように、タイムゾーンを必ず付ける。

   ```bash
   pnpm --filter @sheetdb/server exec wrangler d1 time-travel restore DB --timestamp "<日時>"
   ```

   続けて、すぐにセットアップトークンを消す。`/setup` は `APPLICATION_ID` を確認しないため、手順 1 では止まらない。発行から 30 分以内のトークンが復活すると、それを知る人が Google 連携を変更できる。

   ```bash
   pnpm --filter @sheetdb/server exec wrangler d1 execute DB --remote --command \
     "DELETE FROM configs WHERE key IN ('setup_token_hash', 'setup_token_expires_at', 'setup_oauth_state_hash')"
   ```

3. その時点より後に追加されたマイグレーションを適用し直す。

   ```bash
   pnpm --filter @sheetdb/server exec wrangler d1 migrations apply DB --remote
   ```

4. セッションとメールトークンを消し、キャッシュを破棄する。全員がログインし直すことになる。キャッシュは次の読み取りで取得し直される。`cache_sheets` は行を消さずに未取得の状態へ戻す。消すと、進行中の再取得が古い内容かどうかを判定できなくなるため。

   ```bash
   pnpm --filter @sheetdb/server exec wrangler d1 execute DB --remote --command \
     "DELETE FROM sessions; DELETE FROM email_tokens; DELETE FROM cache_rows; UPDATE cache_sheets SET columns = '[]', row_count = 0, fetched_at = 0, expires_at = 0, refresh_started_at = NULL, last_write_at = max(coalesce(last_write_at, 0), unixepoch() - 1)"
   ```

   それでも、破棄の前に始まった再取得が古い行と ACL を書き戻すことは、完全には防げない。多くは期限切れとして保存され、次の読み取りをきっかけに取得し直されるが、復元した時点のキャッシュに無かったシートでは、キャッシュの期限（既定 30 分）まで残ることがある。

5. API を止めたまま、設定を直す。復元した時点より後に変えた設定（`require_rest_api_key` など）は古い値に戻っているため、SQL でもう一度変える（§3 の「設定値を変更する」）。Google 連携をやり直していた場合は、§3.5 の `curl` でトークンを発行し、連携も行う。Application ID には手順 1 の一時的な値を入力する。
6. `APPLICATION_ID` を元の値に戻し、API を再開する。

   ```bash
   pnpm --filter @sheetdb/server exec wrangler secret put APPLICATION_ID --name my-app
   ```

## 11. コミットしてはいけないもの

次の値は、`wrangler.toml`、`sheetdb.config.json`、ソースコード、Issue、CI のログのどこにも書かない。

- `MASTER_KEY`、`CONFIG_ENCRYPTION_KEY`、`REST_API_KEY`
- `GOOGLE_CLIENT_SECRET`、Google のリフレッシュトークン
- `S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`
- `CLOUDFLARE_API_TOKEN`
- セットアップ用の URL（`/setup?token=...`）
- ローカル開発用の `.dev.vars` と `.env`（`.gitignore` に登録済み）

`wrangler.toml` の `[vars]` にも書かない。平文で保存され、ダッシュボードにも表示される。

次のものは秘匿情報ではなく、自分のリポジトリにコミットしてよい。公開リポジトリに載せるかは運用に合わせて決める。

- `wrangler.toml` の `database_id` と `namespace_id`
- `sheetdb.config.json`。Secret は名前だけが入る。`google_api_key` はブラウザに公開される値だが、HTTP リファラーと API の制限を必ず設定しておく

誤ってコミットしたら、履歴から消すだけで済ませず、必ずその鍵を無効にして新しい値に交換する。

## 12. GitHub Actions で自動デプロイする

`.github/workflows/deploy.yml` は、main への push のうち次のどれかが変わったものと、手動実行で動く。D1 のマイグレーションを適用してから、Worker をデプロイする。

- `packages/server`（`wrangler.toml` を含む）、`packages/shared`、`pnpm-lock.yaml`
- `sheetdb.config.json`
- ワークフロー自身

### 役割分担

このワークフローは再デプロイ専用で、初回の構築は行わない。**先に `sheetdb init`（§2）で、デプロイと Google 連携を済ませておく。**

| 作業 | 方法 |
|---|---|
| D1 の作成、初回の Secret の登録、Google 連携 | `sheetdb init` |
| `settings` の変更 | `sheetdb init` の再実行（§3 の「設定値を変更する」）。`sheetdb.config.json` をコミットしても、`settings` は D1 に書き込まれない |
| Secret の変更 | `wrangler secret put`（§9） |
| マイグレーションとコードの反映 | このワークフロー |

lint、型検査、テストは CI（`ci.yml`）が別に行う。デプロイは CI の完了を待たないため、プルリクエストで CI が通ったことを確かめてから main にマージする。

### 手順

1. `init` が更新した 2 つのファイルをコミットし、main に入れる。どちらにも秘匿情報は入らないが、公開リポジトリでは載せてよい内容かを確かめる（§11）。

   ```bash
   git add sheetdb.config.json packages/server/wrangler.toml
   git commit -m "デプロイ先の設定を追加"
   ```

   ワークフローは、`sheetdb.config.json` から `workerName`、`customDomain`、`d1DatabaseId` を読む。`wrangler.toml` は書き換えず、コミットされた内容のまま使う。`d1DatabaseId` と `wrangler.toml` の `database_id` が違えば、何も変更せずに失敗する。`init` を再実行して値が変わったら、両方をコミットし直す。

2. 次の「API トークンを作る」に従って、API トークンを作る。

3. GitHub リポジトリの「Settings」→「Secrets and variables」→「Actions」→「Secrets」で、次の 2 つを登録する。ほかに登録する値は無い。`sheetdb init` の最後に登録することもでき（§2 の「GitHub Actions の secrets を登録する」）、済んでいればこの手順は要らない。

   | 名前 | 値 |
   |---|---|
   | `CLOUDFLARE_API_TOKEN` | 手順 2 で作った API トークン |
   | `CLOUDFLARE_ACCOUNT_ID` | デプロイ先のアカウント ID（`wrangler whoami` で確認できる） |

4. 「Actions」→「Deploy」→「Run workflow」か、次のコマンドで実行する。選んだブランチの内容がデプロイされるため、通常は main を選ぶ。

   ```bash
   gh workflow run deploy.yml --ref main
   ```

5. 終わったら `https://<ホスト名>/health` を確認する（§2 の「デプロイ後」）。

### API トークンを作る

1. Cloudflare ダッシュボードの [Account API tokens](https://dash.cloudflare.com/?to=/:account/api-tokens) を開き、「Create Token」を選ぶ。
2. テンプレート「Edit Cloudflare Workers」を選ぶ。
3. テンプレートに無い権限を追加し、次の権限がそろうようにする。表に無いもの（Workers KV Storage、Workers R2 Storage など）は外してよい。

   | 範囲 | 権限 | テンプレート | 用途 |
   |---|---|---|---|
   | Account | Workers Scripts: Edit | 含まれる | Worker のデプロイ |
   | Account | Account Settings: Read | 含まれる | アカウントの確認 |
   | Account | D1: Edit | **追加する** | マイグレーションの適用 |
   | Zone | Workers Routes: Edit | 含まれる | カスタムドメインを使う場合だけ |
   | Zone | DNS: Edit | **追加する** | カスタムドメインを使う場合だけ |

   画面によっては、Edit が Write と表示される。

4. 対象を、デプロイ先のアカウントと、使うドメインのゾーンだけに絞って作成する。トークンは一度しか表示されない。

### 動作の詳細

- `sheetdb.config.json` が無いか、Secret が 2 つとも未登録なら、その旨を通知し、何もせずに成功で終わる。Secret が片方だけのときは、足りない名前を表示して失敗する。
- D1 を変更する前に `wrangler whoami` でトークンを確かめ、使えなければ失敗する。このとき確かめるのはトークンが有効かどうかだけで、権限の不足は後の手順で失敗して分かる。
- カスタムドメインに既存の DNS レコードや他の Worker の割り当てがあると、**確認なしで置き換えられる**（§4）。
- 実行は 1 つずつ順に行われる。待っている間に新しい実行が加わると、待っていた古いほうは取り消される。手元での `init` や `wrangler deploy` とは順番が調整されないため、同時に実行しない。
- フォークで使うには、フォーク側の「Actions」タブでワークフローを有効にし、Secret もフォークに登録する。

## 13. npm への公開（メンテナー向け）

CLI（`packages/cli`）は npm パッケージ `sheetdb` として配布する。GitHub Release を公開すると、`.github/workflows/publish.yml` が npm に公開する。SheetDB を使うだけなら、この節の作業は要らない。

認証には npm の [Trusted Publishing](https://docs.npmjs.com/trusted-publishers)（OIDC）を使い、npm のトークンは GitHub に置かない。

### 初回だけ行う準備

Trusted Publisher は npm に**既にあるパッケージ**にしか登録できない（[`npm trust` の前提条件](https://docs.npmjs.com/cli/v11/commands/npm-trust)の「Package must exist」）。そのため、最初の 1 回だけ手動で公開する。2 要素認証を有効にした npm アカウントと、npm 11.15 以上（`npm --version` で確認）が要る。

1. main を取得し、`0.0.0` のまま公開する。手元では来歴（provenance）を作れないため、`--no-provenance` を付ける。

   ```bash
   git switch main && git pull
   pnpm install --frozen-lockfile
   pnpm --filter sheetdb run build
   cd packages/cli
   npm login
   npm publish --no-provenance
   ```

2. Trusted Publisher を登録する。続けて同じディレクトリで実行する。

   ```bash
   npm trust github sheetdb --file publish.yml --repo goofmint/sheet-db --allow-publish
   ```

   npmjs.com の画面で登録する場合は、`sheetdb` の「Settings」→「Trusted Publisher」で「GitHub Actions」を選び、次の値を入れる。大文字と小文字は区別される。

   | 項目 | 値 |
   |---|---|
   | Organization or user | `goofmint` |
   | Repository | `sheet-db` |
   | Workflow filename | `publish.yml` |
   | Environment name | 空のまま |
   | Allowed actions | `npm publish` を許可する（既定では許可されない） |

   npm は登録時に値を検証しない。誤りがあると、公開のときに認証エラー（`ENEEDAUTH`）になる。

3. **2 日以内に**、次の「リリースする」の手順で最初の Release（`v0.1.0`）を公開する。登録から 2 日以内に一度も公開に成功しないと、登録は期限切れになる。その場合は登録を削除して作り直す。

4. 公開に成功したら、`sheetdb` の「Settings」→「Publishing access」で「Require two-factor authentication and disallow tokens」を選ぶ（推奨）。Trusted Publishing はこの設定の影響を受けない。

### リリースする

main の CI が通っていることを確かめて、Release を作る。

```bash
gh release create v0.1.0 --target main --generate-notes
```

- バージョンはタグだけで決まる。`packages/cli/package.json` の `version` は `0.0.0` のままにし、手で変えない。
- タグは `v<semver>` にする。形式が違うと、何も公開せずに失敗する。ビルドメタデータ（`v1.0.0+build`）は、npm が捨ててしまうため使えない。
- `v0.2.0-rc.1` のようなプレリリースは、npm の dist-tag `next` で公開する。`npx sheetdb@latest` の対象にはならず、`npx sheetdb@next` で実行する。判定に使うのはタグだけで、Release の「Set as a pre-release」は見ない。
- 下書きの Release では動かない。公開したときに動く。

### ワークフローの内容

1. タグからバージョンを決める。
2. CI（`ci.yml`）と同じ検査を実行する。
3. バージョンを `package.json` に書き込み（コミットはしない）、ビルドして `npm publish` を実行する。
4. `npx sheetdb@<version> --help` が動くことを確認する。レジストリへの反映を最大 5 分待つ。

npm CLI は 11.5.1 以上が必要で、Node.js 24 の最新版に同梱されているものを使う。Trusted Publishing では来歴が自動で付くが、付かないまま公開されないよう `--provenance` も指定している。

### 失敗したとき

- **公開より前で失敗した**: 一時的な失敗なら、失敗したジョブを再実行する。コードの修正が要るなら、直してから新しいバージョンで Release を作る。
- **公開の後の確認だけが失敗した**: パッケージは公開されている。`npm view sheetdb versions` で確かめ、失敗したジョブだけを再実行する（`gh run rerun <実行 ID> --failed`）。
- 同じバージョンは二度公開できない。公開した内容に問題があれば、新しいバージョンを公開し、古いほうは `npm deprecate` で非推奨にする。
