# SheetDB 要件定義

最終更新: 2026-12-28

本書は SheetDB の要件を定義する正本である。過去ブランチ（`doc/tasks`、`003-next-tasks` の `BASIC.md` / `.specify/memory/constitution.md`）にあった旧仕様（ドメイン sheetdb.app、KV キャッシュ、`_Roles` シート、Web セットアップウィザード）は本書で置き換える。

## 1. 概要

- SheetDB は Google スプレッドシートをバックエンド（データストア）とする BaaS である。
- 公式ドメインは `sheetdb.dev`。
- クライアント向け API は Parse SDK 互換とし、既存の Parse SDK（JavaScript / iOS / Android など）から接続先 URL を差し替えるだけで利用できることを目標とする。

## 2. 技術方針

- 基本的に Cloudflare スタックで構成する。
  - Workers: API サーバー（Hono、TypeScript）
  - D1: 設定・セッション・キャッシュ・ログの保存先
  - ファイルストレージ: S3 互換 API 経由で接続する（Cloudflare R2 も S3 互換 API で扱い、R2 専用バインディングは使わない）。Google Drive にも対応する。
  - 必要に応じて Durable Objects（書き込みの直列化）、Cron Triggers（キャッシュの定期更新）を利用する。
- Google Sheets API v4 を通じてスプレッドシートを読み書きする。

## 3. セットアップ

- セットアップは **CLI** と **Google の Web 画面** の組み合わせで行う。
  - API キー、マスターキー、ストレージ設定などの秘匿情報は CLI のウィザード形式で入力・生成する。
  - 対象スプレッドシートの選択は Google の Web 画面（OAuth 同意と Google Picker）で行う。
- セットアップ完了時に、対象スプレッドシートへ既定シート `_Users`、`_Groups`、`_Files` を作成する。シートが既に存在する場合はそのまま使い、必須カラムが不足していればヘッダー行とメタデータ行にカラムを追加する（既存データは変更しない）。

## 4. データモデル

### 4.1 シート = クラス、行 = オブジェクト

- 1 つのシートが Parse の 1 クラスに対応し、1 行が 1 オブジェクトに対応する。
- 1 行目はカラム名（ヘッダー）、2 行目はカラムごとの型・制約を JSON で記述するメタデータ行、3 行目以降がデータ行である。
- 各オブジェクトの ID は `objectId` とする。

### 4.1.1 カラムメタデータ（2 行目）

- 各カラムの 2 行目セルに、そのカラムの定義を 1 つの JSON オブジェクトで記述する。空セルは「制約なし」として扱う。
- 指定できるキー: `type`（型）、`required`（必須）、`unique`（一意）、`default`（既定値）、`min` / `max`（数値の範囲または文字列長）、`format`（正規表現）。
- `type` の値: `string`、`number`、`boolean`、`date`、`array`、`object`、`pointer`、`file`、`geopoint`。
- 作成・更新時はサーバーがメタデータに従って検証と既定値の適用を行い、違反があればエラーを返す。
- 読み出し時は `type` に従ってセルの値を復元する（例: `date` は Parse の Date 型、`geopoint` は GeoPoint 型）。
- 既定シートと API で自動生成したシートには、サーバーがメタデータ行を書き込む。

### 4.2 既定シート

| シート | 役割 | Parse 側の対応 |
|---|---|---|
| `_Users` | 認証ユーザー（ID / パスワードハッシュ / メール / authData） | `_User` |
| `_Groups` | グループ（ユーザーの集合、権限付与の単位） | `_Role` |
| `_Files` | アップロードファイルのメタ情報 | File |

### 4.3 既定カラム

全シートに以下のカラムを用意する。

- システム: `objectId`、`createdAt`、`updatedAt`
- 権限（行単位 ACL）:
  - `_public_read`、`_public_update`、`_public_delete`
  - `_users_read`、`_users_update`、`_users_delete`
  - `_groups_read`、`_groups_update`、`_groups_delete`

  3 主体（public / users / groups）× 3 操作（read / update / delete）の 9 カラム。

`_` で始まるカラムはシステム予約とし、API レスポンスではそのまま露出せず Parse の `ACL` オブジェクトに変換して返す（詳細は `docs/design.md`）。

### 4.4 シートの自動生成

- API で存在しないクラスへ書き込んだ場合、シートを自動生成する。
- 設定により、API 経由でのシート新規作成を禁止できる（既定: 許可）。

## 5. データ操作

### 5.1 取得（読み取り）

- 読み取りは D1 上のキャッシュから応答する。
- キャッシュの有効期間は設定可能とし、既定値は 30 分。
- キャッシュの更新はバックグラウンドで行い、リクエストをブロックしない（stale-while-revalidate）。

### 5.2 作成・更新

- 作成・更新はリアルタイムに Google スプレッドシートへ反映する。
- 反映後、該当行のキャッシュも即座に更新し、書き込み直後の読み取りで自分の変更が見えるようにする。

### 5.3 削除

- 削除は行を物理的に削除せず、**行のセルを空欄にする**。
- 理由: 行を削除すると後続行の行番号がずれ、並行する更新やキャッシュとの対応が崩れるため。空欄化により行位置を安定させる。
- 空欄行は読み取り時に無視する。
- 削除済み（または存在しない）オブジェクトへの再 DELETE は Parse 準拠で 101（object not found）を返す。

## 6. 権限（行単位 ACL）

- データは行ごとに、公開（public）、グループ（複数指定可）、ユーザー（複数指定可）に対して、取得・更新・削除の権限を定義できる。
- 権限評価の順序は public → groups → users とし、いずれかで許可されれば許可とする。
- リクエストに ACL が無い新規オブジェクトには Parse Server 準拠の既定 ACL（public read / write）を適用する。設定で変更できる。
- **マスターキー** を用意し、マスターキー付きリクエストは ACL を無視して全操作が可能とする。
- マスターキーはサーバーサイドでのみ使用し、クライアントへ配布しない前提とする。

## 7. 認証

- 既定の認証は ID（ユーザー名）とパスワードによる認証とする。パスワードはハッシュ化して `_Users` に保存する。
- ID / パスワード以外の認証方式（ソーシャルログイン、SSO など）が必要な場合は **Auth0** を利用する。
  - Parse SDK の `authData` 機構を用い、`auth0` プロバイダーとして実装する。
- セッショントークンを発行し、Parse の `X-Parse-Session-Token` ヘッダーで受け取る。
- パスワードリセットとメールアドレス確認を初期リリースに含める。Parse 互換の `POST /requestPasswordReset`、`POST /verificationEmailRequest` を提供し、メール送信基盤は Cloudflare Email Service を既定とする。

## 8. ファイル

- ファイルのアップロードと削除に対応する。
- 保存先は次から選択する。
  - S3 互換ストレージ（Cloudflare R2、AWS S3、MinIO など）: エンドポイント / リージョン / バケット / アクセスキー / シークレットを指定する。R2 も S3 互換 API で接続する。
  - Google Drive: セットアップ時に取得した Google 認証を使い、指定フォルダへ保存する。
- メタ情報（名前、URL、サイズ、Content-Type、ACL）は `_Files` シートに保存する。
- ファイルの配信 URL はストレージ直結（S3 公開バケット / R2 カスタムドメイン / Google Drive 共有リンク）のみとし、Worker を経由しない。
- ストレージ上のファイル名（キー）は元のファイル名を使わず、ハッシュ化した推測不能な名前にする。元のファイル名は `_Files` に保存する。URL を知る者は誰でも取得できるため、`_Files` の ACL はメタ情報の取得（`GET /classes/_File`）にのみ適用される。削除はマスターキー必須のため、ACL は関与しない。
- 配信 URL の一覧を他人に取得されないよう、`_Files` の新規行には `default_acl` を適用しない。読み取れるのはアップロードしたユーザーだけとし、マスターキーでアップロードした行はマスターキーでのみ読める。

## 9. Parse SDK 互換

対応範囲（初期リリース）:

- オブジェクトの CRUD（`/classes/:className`）
- クエリ（`where` / `order` / `limit` / `skip` / `keys` / `count`、主要な演算子）
- ユーザー（サインアップ / ログイン / ログアウト / `users/me` / パスワードリセット / メール確認）
- ロール相当（`/roles` を `_Groups` にマッピング）
- ファイル（アップロード / 削除）
- バッチ（`/batch`）
- ACL オブジェクト、`Date` / `Pointer` / `File` / `GeoPoint` 型、`Increment` などの原子操作
- 位置情報クエリ（`$nearSphere`、`$within`、`$geoWithin`）
- マスターキーによる ACL バイパス

第 2 フェーズ以降:

- Cloud Code（Functions / Jobs / Triggers）、LiveQuery、Push 通知
- `Relation` 型、全文検索（`$text`）
- Auth0 以外の `authData` プロバイダー

## 10. 非機能要件

- Google Sheets API のクォータ（プロジェクト単位・ユーザー単位の分間リクエスト数）を考慮し、読み取りはキャッシュで吸収する。
- Cloudflare Workers の実行時間・メモリ制限内で動作する。
- 秘匿情報（Google OAuth クライアントシークレット、リフレッシュトークン、マスターキー、ストレージ鍵）は Workers Secrets または暗号化した上で D1 に保存し、ログやレスポンスに含めない。
- TypeScript で実装し、ユニットテストのカバレッジ 80% 以上を目標とする（`.coderabbit.yaml` の方針に従う）。
- API は Hono OpenAPI でドキュメント化し、入力検証に Zod を用いる。

## 11. 未決事項

2026-12-28 時点で未決事項はない。旧未決事項 1〜7 の決定は §12 の #10〜#16 に記載する。

## 12. 確認済み事項

2026-12-28 に確認した解釈（#17 は 2027-01-02）。変更する場合は本節も更新する。

| # | 項目 | 確認結果 |
|---|---|---|
| 1 | 削除で行を空欄にする目的 | 行番号を固定し、キャッシュや同時更新との対応を崩さないため。空欄行は読み取り時に無視する |
| 2 | キャッシュ期限切れ時の挙動 | 古いキャッシュをそのまま返し、裏で取り直す（stale-while-revalidate）。期限切れ直後の 1 回は古いデータでよい |
| 3 | ACL の判定 | public / groups / users のいずれかで許可されていれば許可（OR） |
| 4 | シートの行構造 | 1 行目カラム名、2 行目に型・制約の JSON メタデータ、3 行目以降データ。旧仕様の 2 行目メタデータは継続する |
| 5 | `createdAt` / `updatedAt` | 全シートに自動付与し、サーバーが値を入れる |
| 6 | Auth0 の組み込み | Parse の `authData` 機構。Auth0 ユーザーも `_Users` に行を持ち、以後は ID/パスワードのユーザーと同じ扱い |
| 7 | ファイル保存先 | S3 互換 API 経由（R2 も S3 互換 API で接続、専用バインディングは使わない）に加え、Google Drive にも対応 |
| 8 | Parse 互換の初期範囲 | CRUD / クエリ / ユーザー / グループ / ファイル / バッチに加えて GeoPoint 型を初期対応。Cloud Code、LiveQuery、Push、Relation、全文検索は第 2 フェーズ以降 |
| 9 | 既定シートの作成 | 既にあればそのまま使うが、不足している必須カラムは追加する |
| 10 | ACL カラム名 | `update` に統一し、`_public_delete` を追加した 9 カラム（§4.3） |
| 11 | フレームワーク | Kagaribi は使わず、Hono + Wrangler 直の pnpm ワークスペース構成。`app/` の削除を確定 |
| 12 | 提供形態 | セルフホスト単一テナントのみ（1 デプロイ = 1 スプレッドシート）。D1 に `app_id` は持たない。ホステッド提供は拡張候補に留める |
| 13 | 新規オブジェクトの既定 ACL | Parse Server 準拠（public read / write）。設定 `default_acl` で変更可。`_Files` は対象外で、アップロードしたユーザーの read のみ（§8） |
| 14 | 削除済みオブジェクトへの再 DELETE | Parse 準拠で 101 を返す |
| 15 | パスワードリセット・メール確認 | 初期リリースに含める。メール送信は Cloudflare Email Service を既定とする |
| 16 | ファイル配信 URL | ストレージ直結のみ。Worker 経由の配信は行わない。ストレージ上のファイル名はハッシュ化する |
| 17 | ログの保存先 | D1 の `logs` テーブル。Workers Logs は使わない。`GET /scriptlog`（マスターキー）で読む |
| 18 | CLI の配布 | npm パッケージ `sheetdb`（`npx sheetdb@latest init`）。GitHub Release から Trusted Publishing で公開 |
