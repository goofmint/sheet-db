# SheetDB

Google スプレッドシートをバックエンドにした、Parse SDK 互換の BaaS。ドメインは `sheetdb.dev`。

## 正本ドキュメント

- `docs/requirements.md`: 要件定義（§12 に確定事項の一覧）
- `docs/design.md`: 基本設計（アーキテクチャ、データモデル、API、キャッシュ、認証、セットアップ）
- `docs/tasks.md`: フェーズ別の実装タスク一覧（チェックリスト。完了したら更新する）

仕様に関わる変更はまず上記を更新してから実装する。過去ブランチの `BASIC.md` や `.specify/` 配下は旧仕様であり参照しない。

## 技術スタック

- Cloudflare Workers + Hono（TypeScript）
- D1: 設定・セッション・キャッシュ・ログ（Drizzle ORM）
- ファイル: S3 互換 API（R2 も S3 互換 API で接続、専用バインディングは使わない）または Google Drive
- Google Sheets API v4（OAuth リフレッシュトークン）
- セットアップは CLI ウィザード + Google の Web 画面（OAuth / Picker）

## 設計上の要点

- 正本は常に Google スプレッドシート。D1 はキャッシュ・設定・ログのみ。
- 読み取りは D1 キャッシュ（TTL 既定 30 分、バックグラウンド更新）。作成・更新はリアルタイムにシートへ反映。
- 削除は行を物理削除せず、セルを空欄にする（行番号を安定させるため）。
- シートは 1 行目カラム名、2 行目に型・制約の JSON メタデータ、3 行目以降データ。
- ID は `objectId`。既定シートは `_Users`、`_Groups`、`_Files`。セットアップ時に無ければ作成し、あっても不足カラムは補完する。
- Parse 互換の初期範囲は CRUD / クエリ / ユーザー / グループ / ファイル / バッチ / GeoPoint。Cloud Code、LiveQuery、Push、Relation、全文検索は第 2 フェーズ以降。
- 行単位 ACL は 3 主体 × 3 操作の 9 カラム: `_public_read` `_public_update` `_public_delete` `_users_read` `_users_update` `_users_delete` `_groups_read` `_groups_update` `_groups_delete`。マスターキーは ACL をバイパス。
- 新規オブジェクトの既定 ACL は Parse Server 準拠（public read / write）。削除済みオブジェクトへの再 DELETE は 101。
- 認証は ID / パスワードが既定。それ以外は Auth0（Parse の `authData` 機構）。パスワードリセットとメール確認（Cloudflare Email Service）を初期リリースに含める。
- ファイル配信 URL はストレージ直結のみ（Worker 経由なし）。ストレージ上のファイル名はハッシュ化する。
- 構成は Hono + Wrangler 直の pnpm ワークスペース（Kagaribi は使わない）。セルフホスト単一テナントのみ。
- `_` 始まりのシート名・カラム名はシステム予約。

## 開発ルール

- 入力検証は Zod、API ドキュメントは Hono OpenAPI。
- 新規クラス・関数にはユニットテストを書き、カバレッジ 80% 以上を目標にする。
- 秘匿情報（マスターキー、Google クライアントシークレット、リフレッシュトークン、ストレージ鍵）はログやレスポンスに出さない。
- コミット・PR のレビューコメントは日本語（`.coderabbit.yaml` 参照）。
