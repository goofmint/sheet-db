# SheetDB

SheetDB is a self-hosted backend-as-a-service that stores its data in Google Sheets and exposes a REST API compatible with the Parse SDK. It runs on Cloudflare Workers, uses D1 for settings, sessions and caching, and stores files in S3-compatible storage (including Cloudflare R2) or Google Drive. One deployment serves one spreadsheet. The rest of the documentation is in Japanese.

SheetDB は、Google スプレッドシートをデータの保存先にする、Parse SDK 互換の BaaS です。自分の Cloudflare アカウントにデプロイして使います。Parse SDK を使うアプリは、接続先と Application ID を変えて接続できます。対応していない機能や動作の違いは [Parse からの移行ガイド](docs/migration-from-parse.md) にまとめています。

## 開発状況

正式リリース前です。Parse 互換 API とセットアップは実装済みです。進み具合は [docs/tasks.md](docs/tasks.md) で確認できます。

## 仕組み

```
Parse SDK / REST クライアント
        │
        ▼
Cloudflare Workers（Hono）
  認証 → ACL の評価 → 読み取り / 書き込み
        │
        ├─ D1 ………………… 設定、セッション、キャッシュ
        ├─ Durable Object … シートへの書き込みを直列化
        │     └─▶ Google スプレッドシート（データの正本）
        └─ ファイル ………… S3 互換ストレージ（R2 を含む）/ Google Drive
```

- データの正本は常にスプレッドシートです。D1 のデータはキャッシュと設定、セッションなどです。
- シートがクラス、行がオブジェクトに対応します。1 行目はカラム名、2 行目は型と制約の JSON、3 行目以降がデータです。
- 読み取りは D1 のキャッシュ（既定 30 分）から返し、期限が切れたら裏で取り直します。作成・更新・削除は、シートに反映してから応答します。
- 削除では行を詰めず、セルを空欄にします。
- 1 つのデプロイが、1 つのスプレッドシートと 1 つの Application ID に対応します。

詳しくは [基本設計](docs/design.md) を参照してください。

## できること

- オブジェクトの作成・取得・更新・削除と、`Increment` などの原子操作
- クエリ（比較、`$in`、`$regex`、`$or`、サブクエリ、並べ替え、件数、`include` など）
- GeoPoint と位置情報クエリ
- ユーザー登録、ログイン、セッション、パスワードリセット、メール確認
- Auth0 によるログイン（任意）
- グループ（Parse の `_Role` に対応）と、行単位の ACL
- ファイルのアップロードと削除
- 最大 50 件のバッチ
- 2 行目のメタデータによる型・必須・一意・範囲などの検証
- クライアントごとのレート制限
- API ドキュメント（`/docs`、`/openapi.json`）

### 初期リリースで対応しないもの

次の機能は第 2 フェーズ以降の候補です。

- Cloud Code（Functions / Jobs / Triggers）
- LiveQuery
- Push 通知
- Relation 型
- 全文検索

複数のアプリを 1 つのデプロイで扱うこと（マルチテナント）と、ホスティングサービスとしての提供も、初期リリースの対象外です。

## クイックスタート

Node.js 24 以上、pnpm、Cloudflare アカウント、Google Cloud のプロジェクトが必要です。

```bash
git clone https://github.com/goofmint/sheet-db.git
cd sheet-db
pnpm install --frozen-lockfile
pnpm --filter @sheetdb/server exec wrangler login

npx sheetdb@latest init
```

CLI は npm パッケージ [`sheetdb`](https://www.npmjs.com/package/sheetdb) です。Worker 本体は含まないため、取得したリポジトリの中で実行します。

`init` は質問に答えると、D1 の作成、Secret の登録、Worker のデプロイを行い、ブラウザで Google 連携の画面を開きます。画面でスプレッドシートを選ぶと、既定のシート（`_Users`、`_Groups`、`_Files`）が作られます。

リポジトリのソースから動かす場合（未公開の変更を試すときなど）は、`npx sheetdb@latest` の代わりにビルドした CLI を使います。

```bash
pnpm --filter sheetdb run build
node packages/cli/dist/index.js init
```

- 準備から Google 連携までの手順: [セットアップガイド](docs/setup.md)
- 手動デプロイ、カスタムドメイン、更新、ロールバック: [デプロイガイド](docs/deploy.md)

セットアップ後は、Parse SDK から次のように接続します。

```js
import Parse from "parse";

Parse.initialize("<Application ID>");
Parse.serverURL = "https://<ホスト名>/parse";

const todo = new Parse.Object("Todo");
await todo.save({ title: "牛乳を買う" });
```

ACL を指定しないオブジェクトは、Parse Server と同じく誰でも読み書きできます。公開する前に [ACL](docs/migration-from-parse.md#acl) を確認してください。

## 開発

pnpm のワークスペースです。

| パッケージ        | 内容                              |
| ----------------- | --------------------------------- |
| `packages/server` | Worker 本体（Hono）               |
| `packages/cli`    | セットアップ用の CLI（`sheetdb`） |
| `packages/shared` | 共通の型と定数（エラーコード等）  |

リポジトリのルートで実行します。

| コマンド            | 内容                                                             |
| ------------------- | ---------------------------------------------------------------- |
| `pnpm lint`         | ESLint                                                           |
| `pnpm typecheck`    | 型検査                                                           |
| `pnpm test`         | 全パッケージのテスト。カバレッジも計測し、80% を下回ると失敗する |
| `pnpm format`       | Prettier で整形する（`docs/` は対象外）                          |
| `pnpm format:check` | 整形されているかを確認する                                       |

1 つのパッケージだけをテストするには、`pnpm --filter @sheetdb/server test` のように指定します。

Worker を手元で起動するには、次を実行します。

```bash
pnpm --filter @sheetdb/server run db:migrate:local
pnpm --filter @sheetdb/server run dev
```

`/health` と `/docs` は、このまま確認できます。Parse 互換 API を使うには、Secret と Google 連携の設定も必要です。

## ドキュメント

| 文書                                                   | 内容                                         |
| ------------------------------------------------------ | -------------------------------------------- |
| [セットアップガイド](docs/setup.md)                    | 準備、`sheetdb init`、Google 連携            |
| [デプロイガイド](docs/deploy.md)                       | 手動デプロイ、運用、更新、ロールバック       |
| [Parse からの移行ガイド](docs/migration-from-parse.md) | 互換性、動作の違い、未対応の機能、確認リスト |
| [要件定義](docs/requirements.md)                       | 要件と確定事項                               |
| [基本設計](docs/design.md)                             | データ構造、API、キャッシュ、認証の仕様      |
| [実装タスク](docs/tasks.md)                            | タスクの一覧と進み具合                       |

## ライセンス

[MIT](LICENSE)
