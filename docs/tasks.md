# SheetDB 実装タスク

最終更新: 2026-12-28

`docs/requirements.md` と `docs/design.md` を実装に落とし込んだタスク一覧。各タスクは 1 PR 程度の粒度を目安にし、完了条件を満たしたらチェックを付ける。設計書の該当節を「設計 §x.y」で示す。

共通ルール:

- 新規のクラス・関数にはユニットテストを付け、カバレッジ 80% 以上を維持する。
- API ルートは Hono OpenAPI で定義し、入力検証は Zod で行う。
- 秘匿情報をログ・レスポンス・テストフィクスチャに含めない。
- 仕様に影響する変更は先に `docs/` を更新する。

## フェーズ 0: 未決事項の確定と基盤

2026-12-28 にすべて確定済み（要件 §12 #10〜#16）。

- [x] T0-1 ACL カラム名を確定する。決定: `update` に統一し `_public_delete` を追加した 9 カラム。要件 §4.3、設計 §2.1 / §3.1 / §5.1 を更新済み
- [x] T0-2 フレームワーク構成を確定する。決定: Hono + Wrangler 直。`app/` の削除を確定（T0-5 でコミットする）
- [x] T0-3 提供形態を確定する。決定: セルフホスト単一テナントのみ。D1 に `app_id` は持たない
- [x] T0-4 既定 ACL / 再 DELETE / ファイル配信 URL を確定する。決定: Parse 準拠の public read/write、101 を返す、ストレージ直結のみ（ファイル名はハッシュ化）。パスワードリセット・メール確認は初期リリースに含める（T6-9 / T6-10）

基盤:

- [x] T0-5 pnpm ワークスペースを作成する（`packages/server`、`packages/cli`、`packages/shared`）。TypeScript、ESLint、Prettier、Vitest を共通設定で導入する。旧 `app/`（Kagaribi 構成）の削除をコミットする
- [x] T0-6 `packages/server` に Hono + Wrangler の最小 Worker を作り、`GET /health` が動く状態でデプロイできるようにする（設計 §1.2）
- [x] T0-7 D1 と Drizzle を導入し、`configs` / `sessions` / `email_tokens` / `cache_sheets` / `cache_rows` のマイグレーションを作成する（設計 §5.1 / §6.1 / §6.3 / §8.3）
- [x] T0-8 `@cloudflare/vitest-pool-workers` で D1 を含むテストが走る構成を作る。CI（GitHub Actions）で lint / typecheck / test を実行する
- [x] T0-9 `packages/shared` に ACL カラム名、予約カラム、Parse エラーコード、設定キーの定数と型を定義する（設計 §2.1 / §4.5 / §8.3）
- [x] T0-10 Secrets と設定の読み出し層を作る（Workers Secret + D1 `configs`、AES-GCM による暗号化値の復号。設計 §8.3）

## フェーズ 1: Google Sheets 連携

- [x] T1-1 Google OAuth トークン管理を実装する（リフレッシュトークンからアクセストークンを取得・キャッシュ、失効時のエラー）
- [x] T1-2 Sheets API v4 クライアントを実装する（`values.get` / `values.update` / `values.batchUpdate` / `values.clear` / シート追加 / ヘッダー行拡張）。429 / 5xx は指数バックオフで最大 3 回再試行する（設計 §5.4）
- [x] T1-3 2 行目メタデータのパーサーと検証器を実装する（`type` / `required` / `unique` / `default` / `min` / `max` / `format`。不正 JSON は検証エラー。設計 §2.1.1）
- [x] T1-4 値のエンコード・デコードを実装する（string / number / boolean / Date / Pointer / File / GeoPoint / 配列 / オブジェクト。`type` 無しカラムの推定ルール。設計 §2.2）
- [x] T1-5 シート読み込みを実装する（ヘッダー行 + メタデータ行 + データ行の取得、空欄行の除外、行番号の保持）
- [x] T1-6 シート自動生成とカラム自動追加を実装する（予約カラムとメタデータ行の書き込み、`allow_create_sheet_via_api` / `allow_add_column_via_api` の判定。設計 §2.1）
  - 追補 T1-6b（#127）: `addColumns` の追加位置を、見出しの右端からシート全体の使用範囲の右端に変更した。見出しの無い既存データが新しいカラムの値として読まれるのを防ぐ
- [x] T1-7 既定シート `_Users` / `_Groups` / `_Files` の定義と「無ければ作成、あれば不足カラムを補完」処理を実装する（設計 §2.3〜§2.5 / §8.2）
- [x] T1-8 テスト用スプレッドシートを用意し、CI からシークレット経由で統合テストを実行できるようにする
- [x] T1-9 テスト用の認証情報を取得するスクリプトから GitHub Actions のシークレットを直接登録できるようにする（`--register` / `--run`。設計 §9）

## フェーズ 2: キャッシュ層

- [x] T2-1 `cache_sheets` / `cache_rows` へのシート全体の取り込み（置き換え）を実装する。ACL カラムは専用列、その他は `data` JSON に格納する（設計 §5.1）
- [x] T2-2 読み取りフローを実装する（キャッシュ無しは同期取得、期限切れは古い値を返しつつ `ctx.waitUntil` で再取得、`refresh_started_at` による多重更新抑止。設計 §5.2）
- [x] T2-3 行単位のキャッシュ更新を実装する（作成・更新・削除後に該当行だけを反映。設計 §5.3）
- [x] T2-4 Cron Trigger による期限間近シートの先回り更新を実装する（任意設定）
- [x] T2-5 `cache_ttl_seconds` の設定反映と、マスターキーによる手動キャッシュ無効化エンドポイントを実装する

## フェーズ 3: Parse 互換 API コア

- [x] T3-1 Parse 互換の共通ミドルウェアを実装する（`X-Parse-Application-Id` 検証、`X-Parse-REST-API-Key` の任意必須化、本文中の `_ApplicationId` / `_method` 形式への対応、CORS。設計 §4.1）
- [x] T3-2 Parse 形式のエラーレスポンスとエラーコード表を実装する（設計 §4.5）
- [x] T3-3 `objectId` 生成（10 文字英数字）と `createdAt` / `updatedAt` の付与を実装する
- [x] T3-4 スプレッドシート単位の Durable Object（書き込み直列化）を実装する。`row_count + 1` への明示的な行書き込み、`unique` 判定、原子操作の読み書きをこの中で行う（設計 §5.3）
- [x] T3-5 `POST /classes/:className`（作成）を実装する。メタデータ検証、既定値適用、シート自動生成、キャッシュ反映を含む
- [x] T3-6 `GET /classes/:className/:objectId`（単体取得）を実装する
- [x] T3-7 `PUT /classes/:className/:objectId`（更新）を実装する。変更セルのみ `batchUpdate`、新規カラムのヘッダー拡張を含む
- [x] T3-8 原子操作 `Increment` / `Add` / `AddUnique` / `Remove` / `Delete` を実装する（設計 §4.4）
- [x] T3-9 `DELETE /classes/:className/:objectId`（行の空欄化）を実装する。削除済み・存在しないオブジェクトへの DELETE は 101 を返す
- [x] T3-10 `/classes/_User` / `/classes/_Role` を `/users` / `/roles` の処理へルーティングし、`_` 始まりのその他クラス名は 103 を返す
- [x] T3-13 表記だけが違うクラス名への保存が 103 を返すことを保証する（設計 §2.1）

## フェーズ 4: ACL

- [x] T4-1 Parse `ACL` オブジェクトと ACL カラムの相互変換を実装する（`write` → update + delete、片方のみの場合の拡張キー返却、`role:` プレフィックス。設計 §3.1）
- [x] T4-2 ACL 評価器を実装する（マスターキー → public → groups → users の順、OR 判定。設計 §3.2）
- [x] T4-3 グループ所属の解決を実装する（`_Groups` キャッシュから、1 段の子グループまで。リクエスト内でメモ化）
- [x] T4-4 クエリの ACL フィルタを SQL WHERE に組み込む（設計 §4.3）
- [x] T4-5 既定 ACL の適用を実装する（設定 `default_acl`、既定は Parse 準拠の `{"*":{"read":true,"write":true}}`。`_Users` のみ本人 update / delete + public read。設計 §3.3）
- [x] T4-6 マスターキーの検証（タイミング安全な比較）と ACL バイパスを実装する（設計 §6.4）
- [x] T4-7 レスポンスから `_` 始まりカラムと `_password_hash` を除外し、`ACL` オブジェクトとして返す処理を実装する

## フェーズ 5: クエリ

- [x] T5-1 `where` パーサーと SQL 変換器を実装する（`json_extract` ベース。`$lt $lte $gt $gte $ne $in $nin $exists $regex $all $or $and $nor`。設計 §4.3）
- [x] T5-2 `$select` / `$dontSelect` / `$inQuery` / `$notInQuery` をサブクエリ先行実行 + `$in` 展開で実装する
- [x] T5-3 `order` / `limit`（既定 100、上限 `query_limit_max`）/ `skip` / `keys` / `excludeKeys` / `count` を実装する
- [x] T5-4 `include` による Pointer の展開を実装する（キャッシュ内で解決、ネスト 1 段から）
- [x] T5-5 `$within.$box` を、`cache_rows.data` 内の GeoPoint の緯度・経度に対する SQL 範囲条件で実装する（専用の列は追加しない。設計 §4.3、§5.1）
- [x] T5-6 `$nearSphere`（距離上限 3 種）と `$geoWithin.$polygon` / `$centerSphere` を、SQL 事前絞り込み後に Worker 内のハバーサイン計算で実装する。`$nearSphere` は距離順に並べ替える
- [x] T5-7 未対応演算子（`$relatedTo` / `$text`）で 102 を返す
- [x] T5-8 `GET /classes/:className`（クエリ）エンドポイントを上記を組み合わせて実装する

## フェーズ 6: 認証・ユーザー・グループ

- [x] T6-1 パスワードハッシュ（PBKDF2-SHA256、反復 100,000 以上、ランダムソルト、`pbkdf2-sha256$…` 形式）を実装する（設計 §6.1）
- [x] T6-2 セッション発行・検証・失効を実装する（`r:` プレフィックス、D1 `sessions`、`session_ttl_seconds`）
- [x] T6-3 `POST /users`（サインアップ）を実装する。`username` / `email` の一意チェック、200 / 201 / 202 / 203 エラー、本人向け既定 ACL
- [x] T6-4 `GET,POST /login`、`POST /logout`、`GET /users/me`、`GET /sessions/me` を実装する
- [x] T6-5 `GET /users`、`GET,PUT,DELETE /users/:objectId` を `_Users` への ACL 適用付きで実装する。パスワード更新時は再ハッシュする
- [x] T6-6 Auth0 連携を実装する（JWKS 取得とキャッシュ、ID トークン検証、`authData.auth0.id` による既存ユーザー照合または新規作成、未設定時は 252。設計 §6.2）
- [x] T6-7 `_Groups` に対する `POST,GET /roles`、`GET,PUT,DELETE /roles/:objectId` を実装する（`name` 一意、`users` / `groups` 配列）
- [x] T6-8 セッション付きリクエストでの ACL 評価（グループ所属を含む）の統合テストを書く
- [x] T6-9 `EmailProvider` インターフェースと Cloudflare Email Service 実装、D1 `email_tokens` を作る（設計 §6.3）
- [x] T6-10 パスワードリセットとメール確認を実装する（`POST /requestPasswordReset`、`POST /verificationEmailRequest`、`/apps/:appId/request_password_reset`、`/apps/:appId/verify_email`、`verify_user_emails` 設定、204 / 205 エラー。設計 §6.3）

## フェーズ 7: ファイル

- [x] T7-1 `StorageProvider` インターフェース（`put` / `delete` / `publicUrl`）とファイル名のハッシュ化関数（SHA-256 + 元の拡張子）を定義する（設計 §7）
- [x] T7-2 S3 互換プロバイダーを `aws4fetch` で実装する（`publicUrl` は `s3_public_base_url` + キー）。結合テストは S3 互換サーバーの versitygw に対して実施済み
- [x] T7-3 Google Drive プロバイダーを Drive API v3 で実装する（T1-1 のトークンを流用、`google_drive_folder_id` 配下に保存、「リンクを知る全員が閲覧可」の権限付与と `uc?id=` 形式の URL）
- [x] T7-4 `POST /files/:fileName` を実装する（ストリーム転送、`max_file_size_bytes`、ハッシュ化したキー、`_Files` への行追加（`name` / `originalName` / `url` / `provider`））
- [x] T7-5 `DELETE /files/:fileName` をマスターキー必須で実装する（`:fileName` はハッシュ名。ストレージ削除 + `_Files` 行の空欄化）
- [x] T7-6 ファイル URL がストレージ直結で返り、Worker 経由の配信エンドポイントを持たないことを確認する。`_Files` のメタ情報取得（`GET /classes/_File`、読み取り専用）に ACL が効くことをテストする
- [x] T7-7 `File` 型フィールドとして保存・取得できることを CRUD と結合してテストする
- [x] T7-8 S3 互換プロバイダーの結合テストを MinIO と AWS S3 のエミュレーターに対して実行し、R2 に対して手動で実行するワークフロー `s3-integration.yml` を用意する（T7-2 の残り。実行方法は設計 §9.1）。2026-12-31 に MinIO（RELEASE.2025-10-15T17-29-55Z）と CloudServer（9.6.13）で 5 件すべて成功
- [x] T7-9 S3 互換プロバイダーの結合テストを R2 に対して実行する（T7-8 から分割。シークレットの登録後に `s3-integration.yml` を手動で実行する。設計 §9.1）

## フェーズ 8: 付随 API とドキュメント

- [x] T8-1 `POST /batch`（最大 50 件、各要素の成功・失敗を Parse 形式で返す）を実装する
- [x] T8-2 `GET /schemas`、`GET /schemas/:className`（マスターキー必須。ヘッダー行とメタデータ行から生成）を実装する。`PUT` によるメタデータ更新は任意
- [x] T8-3 `/functions/*` / `/jobs/*` / `/push` / `/installations` に未対応エラーを返す
- [x] T8-4 Hono OpenAPI による API ドキュメントを生成し、`/docs` で参照できるようにする
- [x] T8-5 Parse JavaScript SDK を接続した E2E テスト（サインアップ → オブジェクト作成 → クエリ → ファイル → ACL 拒否 → 削除）を作成する
- [x] T8-6 Parse JavaScript SDK が実際に呼ぶ経路との互換性を補う（末尾の `/`、`/health`、`/aggregate`、`/classes/_Installation` など）

## フェーズ 9: セットアップ

CLI（`packages/cli`、設計 §8.1）:

- [x] T9-1 CLI の骨組み（`npx sheetdb init`、対話プロンプト、`sheetdb.config.json` の保存）を作る
- [x] T9-2 Cloudflare ログイン確認と、D1 作成・マイグレーション・`wrangler secret put`・`wrangler deploy` の自動実行を実装する
- [x] T9-3 Google OAuth クライアント ID / シークレットの入力と作成手順の表示を実装する（Application ID / マスターキーの自動生成と表示は、Secret を登録する T9-2 のデプロイのステップで行う）
- [x] T9-4 ストレージ選択（S3 互換 / Google Drive）の入力を実装する。R2 選択時は `wrangler r2 bucket create` と S3 API トークン作成を案内する
- [x] T9-5 任意設定（Auth0、キャッシュ TTL、シート作成可否、メール送信元 / `public_url` / `verify_user_emails`、`s3_public_base_url` など）の入力を実装する
- [x] T9-6 ワンタイムのセットアップトークンを発行してブラウザを開き、完了をポーリングし、結果（エンドポイント / Application ID / マスターキー）を表示する
- [x] T9-11 `sheetdb.config.json` の `settings` を、`deploy` ステップで D1 `configs` に書き込む
- [x] T9-12 `init` の最後に、自動デプロイ用の secrets（`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`）を `gh` で GitHub Actions に登録できるようにする（任意。設計 §8.1.5）

Web 画面（Worker 側 `/setup`、設計 §8.2）:

- [x] T9-7 セットアップトークン検証付きの `/setup` ページを実装する（有効期間内のみ応答）
- [x] T9-8 Google OAuth（スコープ `drive.file`）のフローと、リフレッシュトークンの暗号化保存を実装する
- [x] T9-9 Google Picker によるスプレッドシート選択と、Google Drive 選択時のフォルダ選択を実装する
- [x] T9-10 既定シートの作成・不足カラム補完（T1-7）を呼び出し、完了後にセットアップトークンを失効させる

## フェーズ 10: 運用と公開

- [x] T10-1 構造化ログとエラーハンドリングを整備する（秘匿情報のマスク、Sheets API エラーの分類）
- [x] T10-2 レート制限（セッションまたは IP アドレス単位、設計 §4.6）を実装する
- [x] T10-3 README とセットアップガイド、Parse SDK からの移行ガイドを書く（`sheetdb.dev` のドキュメント原稿を兼ねる）
- [x] T10-4 デプロイ手順（`docs/deploy.md`）と本番用 `wrangler.toml`（カスタムドメイン、Cron）を整備する
- [x] T10-5 第 2 フェーズ候補（Cloud Code 相当、LiveQuery 相当、Relation、全文検索、ホステッド提供）を別 issue に切り出す
- [x] T10-6 GitHub Actions から Cloudflare Workers へ自動デプロイする（`.github/workflows/deploy.yml`、手順は `docs/deploy.md` §12）
- [x] T10-7 ログを D1 に保存し、`GET /scriptlog`（マスターキー）で読めるようにする（設計 §10.5）
- [x] T10-8 CLI を npm パッケージ `sheetdb` として GitHub Release から自動公開する（`.github/workflows/publish.yml`、手順は `docs/deploy.md` §13）
- [x] T10-9 Cron Trigger が無くてもログの保持期間が守られるよう、書き込み時に古いログを削除する（設計 §10.5）

## フェーズ 11（第 2 フェーズ候補）

初期リリースには含めない（要件 §9、設計 §11）。論点と完了条件は各 Issue に記載する。

- [ ] Cloud Code 相当（保存・削除のフックと Cloud Functions）: [#190](https://github.com/goofmint/sheet-db/issues/190)
- [ ] LiveQuery 相当（Durable Objects + WebSocket）: [#191](https://github.com/goofmint/sheet-db/issues/191)
- [ ] `Relation` 型と `$relatedTo`: [#192](https://github.com/goofmint/sheet-db/issues/192)
- [ ] 全文検索（`$text`）: [#193](https://github.com/goofmint/sheet-db/issues/193)
- [ ] Push 通知と Installations: [#194](https://github.com/goofmint/sheet-db/issues/194)
- [ ] Auth0 以外の `authData` プロバイダー（Google / Apple / 匿名など）: [#199](https://github.com/goofmint/sheet-db/issues/199)
- [ ] `sheetdb.dev` でのホステッド提供（マルチテナント化）: [#195](https://github.com/goofmint/sheet-db/issues/195)
- [ ] スプレッドシート切り替え時に古い内容がキャッシュに残る競合を防ぐ: [#196](https://github.com/goofmint/sheet-db/issues/196)
- [ ] 大きなバッチが D1 のクエリ数の上限に達しないか確かめて対処する: [#197](https://github.com/goofmint/sheet-db/issues/197)

## 依存関係の目安

```
フェーズ 0 ─▶ 1 ─▶ 2 ─▶ 3 ─▶ 4 ─▶ 5
                         │         │
                         ├─▶ 6 ────┤
                         ├─▶ 7 ────┤
                         └─▶ 8 ◀───┘
フェーズ 1 ─▶ 9（セットアップは Sheets 連携ができ次第、並行して進められる）
フェーズ 0〜9 ─▶ 10 ─▶ 11（初期リリース後）
```

フェーズ 6 と 7 はフェーズ 3 の完了後に並行して進められる。フェーズ 9 の CLI 部分（T9-1〜T9-6、T9-11、T9-12）はフェーズ 0 完了後すぐに着手できる。
