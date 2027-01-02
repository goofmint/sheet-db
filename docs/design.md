# SheetDB 基本設計

最終更新: 2026-12-28

`docs/requirements.md` の要件を実現するための設計。要件 §12 の確定事項を反映している。

## 1. アーキテクチャ

```
 Parse SDK / REST クライアント
          │  X-Parse-Application-Id / X-Parse-Session-Token / X-Parse-Master-Key
          ▼
 ┌──────────────────────────── Cloudflare ────────────────────────────┐
 │  Workers (Hono)                                                     │
 │   ├ 認証ミドルウェア（セッション / マスターキー / Auth0 JWT）        │
 │   ├ Parse 互換ルーター（/classes, /users, /login, /roles, /files…） │
 │   ├ ACL 評価                                                         │
 │   ├ キャッシュ層 ──────────────▶ D1（cache_sheets / cache_rows）     │
 │   ├ シート書き込み ───▶ Durable Object（スプレッドシート単位で直列化）│
 │   └ ファイル層 ──────────────▶ S3 互換（R2 含む）/ Google Drive       │
 │  D1: configs / sessions / cache_* / logs                            │
 │  Cron Trigger: 期限切れキャッシュの先回り更新（任意）                │
 └──────────────┬──────────────────────────────────────────────────────┘
                │ Google Sheets API v4（OAuth リフレッシュトークン）
                ▼
        Google スプレッドシート（正本）
```

- 正本（source of truth）は常に Google スプレッドシート。D1 は設定・セッション・キャッシュ・ログ（§10.5）のみを持つ。
- 1 デプロイ（Worker）= 1 スプレッドシート = 1 Parse アプリケーション（Application ID）。セルフホスト単一テナントのみを対象とし、D1 のテーブルに `app_id` は持たない（要件 §12 #12）。

### 1.1 技術スタック

| 領域 | 採用 |
|---|---|
| 言語 | TypeScript |
| API | Hono（Workers）、`@hono/zod-openapi` でドキュメントと入力検証 |
| DB | Cloudflare D1 + Drizzle ORM |
| 書き込み直列化 | Durable Objects（スプレッドシート ID ごとに 1 インスタンス） |
| ファイル | S3 互換ストレージ（R2 含む。`aws4fetch` で署名）/ Google Drive API |
| メール | Cloudflare Email Service（パスワードリセット、メール確認） |
| 暗号 | WebCrypto（PBKDF2-SHA256 によるパスワードハッシュ、AES-GCM による秘匿設定の暗号化） |
| CLI | Node.js（npm パッケージ `sheetdb`、`npx sheetdb@latest init`） |
| テスト | Vitest + `@cloudflare/vitest-pool-workers` |

### 1.2 リポジトリ構成（案）

```
sheet-db/
├ docs/                    要件・設計
├ packages/
│  ├ server/               Worker 本体（Hono）
│  │  ├ src/
│  │  │  ├ routes/         Parse 互換エンドポイント
│  │  │  ├ middleware/     認証・CORS・レート制限
│  │  │  ├ errors/         Parse 形式のエラー、例外の変換、OpenAPI のエラースキーマ
│  │  │  ├ acl/            ACL 評価・ACL ⇔ カラム変換
│  │  │  ├ cache/          D1 キャッシュ、SWR
│  │  │  ├ do/             シートへの書き込みを直列化する Durable Object
│  │  │  ├ db/             D1 スキーマ（Drizzle）と接続
│  │  │  ├ google/         Google OAuth のトークン管理（Sheets と Drive で共用）
│  │  │  ├ sheets/         Google Sheets API クライアント、値のエンコード
│  │  │  ├ query/          Parse where → SQL 変換
│  │  │  ├ storage/        S3 互換 / Google Drive ストレージ
│  │  │  ├ schema/         2 行目メタデータの解析・検証・既定値適用
│  │  │  ├ auth/           パスワード、セッション、Auth0
│  │  │  ├ email/          メール送信（パスワードリセット、メール確認）
│  │  │  └ setup/          CLI から呼ばれるセットアップ用エンドポイント
│  │  ├ drizzle/           マイグレーション
│  │  └ wrangler.toml
│  ├ cli/                  セットアップウィザード
│  └ shared/               型定義・定数（ACL カラム名、エラーコード）
└ CLAUDE.md
```

Kagaribi は使わず、Hono + Wrangler 直の構成とする。旧 `app/`（Kagaribi 構成）は削除を確定する（要件 §12 #11）。

## 2. スプレッドシートの構造

### 2.1 行とカラム

- 1 行目: カラム名。2 行目: カラムメタデータ（JSON）。3 行目以降: データ行。
- 空欄行（全セルが空）は削除済みとして無視する。
- 予約カラム（全シート共通、自動生成時に作成）:

| カラム | 型 | 説明 |
|---|---|---|
| `objectId` | string | 10 文字の英数字。Parse と同形式 |
| `createdAt` | ISO 8601 文字列 | 作成日時（UTC） |
| `updatedAt` | ISO 8601 文字列 | 更新日時（UTC） |
| `_public_read` | TRUE/FALSE | 誰でも読める |
| `_public_update` | TRUE/FALSE | 誰でも更新できる |
| `_public_delete` | TRUE/FALSE | 誰でも削除できる |
| `_users_read` | JSON 配列 | 読めるユーザーの objectId |
| `_users_update` | JSON 配列 | 更新できるユーザーの objectId |
| `_users_delete` | JSON 配列 | 削除できるユーザーの objectId |
| `_groups_read` | JSON 配列 | 読めるグループ名 |
| `_groups_update` | JSON 配列 | 更新できるグループ名 |
| `_groups_delete` | JSON 配列 | 削除できるグループ名 |

ACL カラムは 3 主体 × 3 操作の 9 列で、名前は `_<主体>_<操作>`（要件 §12 #10）。

- シート名の制約: 英数字とアンダースコア。`_` 始まりはシステム予約で API からは作成不可。
- 新規フィールドを含む書き込みがあった場合、ヘッダー行にカラムを追加し、2 行目には値から推定した `{"type": ...}` を書き込む（Parse のスキーマレス挙動に合わせる）。設定 `allow_add_column_via_api` で禁止可能。

シートの読み込みは `packages/server/src/sheets/reader.ts` に集約し、次の取り決めに従う。

- **カラム名**: 前後の空白を除いて読む。空のカラム名の列は無視するが、列番号がずれないように位置は残す。同じ名前（大文字小文字は区別する）が 2 つ以上あれば、どちらの列が正しいか決められないため、シート全体を 142 のエラーとする。`_` 始まりで予約カラムに無い名前は、通常のカラムとして読む。
- **空欄行**: カラム名の無い列も含め、すべてのセルが空の行とする。空白文字・`0`・`FALSE` は値とみなす。
- **識別できない行**: 値はあるが `objectId` が空、形式（10 文字の英数字）が不正、または上の行と重複している行は、オブジェクトとして扱わない。シートの内容は変更せず、行番号と理由だけを読み込み結果の `skipped` で返す。重複は最初の行を採用する。
- **行番号**: シートに表示される番号（1 始まり）をそのまま使う。空欄行や識別できない行を除いても詰めない。

シートとカラムの追加は `packages/server/src/sheets/schema-writer.ts` に集約し、次の取り決めに従う。

- **シート名**: 英字で始まる英数字とアンダースコア、100 文字以内。既定シートの準備など内部の処理だけが、先頭に `_` を 1 つ付けられる。違反は 103。同名の判定は、Google スプレッドシートに合わせて大文字小文字を区別しない。表記だけが違うシートが既にあるときの作成も、`allow_create_sheet_via_api` にかかわらず 103 とする。
- **表記だけが違うシートの読み書き**: クラス名は大文字小文字を区別し、`Todo` シートを `todo` クラスとしては扱わない（検索は空の結果、1 件の取得・更新・削除は 101）。Sheets API はシートの追加では表記だけの違いを重複として拒否する（400 `INVALID_ARGUMENT`）一方、値の読み書きでは区別せずに成功する。そのままでは `todo` への保存が `Todo` シートに書き込まれ、キャッシュも別々になる。このため `SheetsClient.getSheetValues()` は、応答の `range` が示す正式なシート名を要求した名前と比べ、違えばシートが無いときと同じ `invalid_request` とする。追加のリクエストは要らず、行の書き込みとキャッシュの取得は必ずこの読み込みから始まるため、他の操作では確かめない。
- **カラム名**: 英字で始まる英数字とアンダースコア。API から予約カラムや `_` 始まりのカラムは追加できず、105 とする。この制約は新しく追加するカラムだけに適用し、手作業で作られた既存のカラム名（日本語など）はそのまま使える。
- **シートの作成**: 上表の順に予約カラムを置き、その右に作成時のフィールドを並べる。予約カラムの 2 行目には §2.1.1 の固定メタデータを書く。`allow_create_sheet_via_api` が false なら 141。作成時のフィールドはシート作成の一部とみなし、`allow_add_column_via_api` は適用しない。
- **カラムの追加**: シート全体（見出し・メタデータ・データ行）で使われている最も右の列の、さらに右に追加し、既存のカラムとデータ行は変更しない。見出しより右にあるデータが、追加したカラムの値として読まれるのを防ぐため。間の列は名前の無い列として残す。計算結果が空の数式も使われているとみなす。確認のため、追加するときだけシート全体の読み込みが 1 回増える。`allow_add_column_via_api` が false なら 119。追加するカラムが無ければ、設定にかかわらず成功とする。
- **型の推定**: 値が `null` のフィールドは型を決められないため、2 行目に `{}` を書く。
- **途中で失敗したとき**: カラム名とメタデータは 1 リクエストで書き、片方だけが残らないようにする。作成しようとした名前のシートが既にあれば、完全に空（数式も無い）の場合だけ作成の続きとして見出しを書く。見出しがあれば変更せずに使い、データだけがあって見出しが無ければ 142 とする。
- **直列化**: 追加位置は直前に読んだ見出しとシート全体の使用範囲から決めるため、書き込みの直列化（§5.3）の中で、キャッシュではなくシートから見出しを読み直して行う。

### 2.1.1 カラムメタデータ（2 行目）

各カラムの 2 行目セルに 1 つの JSON オブジェクトを置く。空セルは制約なし（型は値から推定）。

```json
{"type": "string", "required": true, "unique": true, "format": "^[a-z0-9_]+$"}
{"type": "number", "min": 0, "max": 100, "default": 0}
{"type": "geopoint", "required": true}
```

| キー | 意味 |
|---|---|
| `type` | `string` `number` `boolean` `date` `array` `object` `pointer` `file` `geopoint` |
| `required` | 作成時に必須。更新で `Delete` 操作による削除を拒否 |
| `unique` | シート内で一意（Durable Object 内で、シートの最新の内容に対して判定。§5.3） |
| `default` | 作成時に値が無ければ適用 |
| `min` / `max` | `number` は値の範囲、`string` は文字数、`array` は要素数 |
| `format` | `string` に対する正規表現 |

- 検証エラーは Parse の 111（IncorrectType）、142（ValidationError）相当で返す。
- 不正な JSON、未知のキー・型、値の型が違うキー、不正な正規表現、`min` > `max` は、メタデータ自体の検証エラー（142）とする。空白だけのセルは空セルとして扱う。
- `null`、`undefined`、`Delete` 操作は「値が無い」とみなす。作成時は `default` を適用してから `required` を判定し、適用した既定値も検証する。更新時は既定値を適用せず、`required` のカラムを空にする操作を拒否する。
- `string` の文字数は Unicode コードポイント数で数える。`format` は書かれたとおりに照合する（暗黙のアンカーは付けない）。`type` が無いカラムでは、`min` / `max` / `format` を実際の値の型に応じて適用する。
- 予約カラムのメタデータは以下で固定する。シート上の 2 行目の内容が異なっていても、こちらを優先する。

| カラム | メタデータ |
|---|---|
| `objectId` | `{"type":"string","required":true,"unique":true}` |
| `createdAt` `updatedAt` | `{"type":"date"}` |
| `_public_read` `_public_update` `_public_delete` | `{"type":"boolean","default":false}` |
| `_users_*` `_groups_*`（各 3 カラム） | `{"type":"array","default":[]}` |

- ACL カラムの `default` は値がまったく無いときの安全側の値。新規行の既定 ACL（§3.3）は、検証より前に ACL 層が値として設定する。
- メタデータ行の内容は `/schemas` エンドポイント（マスターキー必須、§4.2）で読める。変更はシート上で行う。API からの変更は未対応。

### 2.2 値のエンコード

セルは文字列・数値・真偽値しか持てないため、以下の規則で保存する。

| JSON 値 | セル |
|---|---|
| string | そのまま |
| number / boolean | ネイティブ値 |
| null / undefined | 空セル（書き込み時は空文字 `""`。Sheets API は `null` を「変更しない」と解釈するため使わない） |
| `{__type: "Date", iso}` | ISO 8601 文字列（UTC、ミリ秒付きに正規化。例: `2026-12-28T01:23:45.000Z`） |
| `{__type: "Pointer", className, objectId}` | JSON 文字列 |
| `{__type: "File", name, url}` | JSON 文字列 |
| `{__type: "GeoPoint", latitude, longitude}` | JSON 文字列 |
| 配列 / オブジェクト | JSON 文字列 |

読み出し時は 2 行目の `type` に従って復元する。`type` が無いカラムは、セルが `{` または `[` で始まり JSON としてパースできれば構造化値、ISO 8601 に一致すれば `Date`、それ以外は文字列・数値・真偽値のネイティブ値として扱う。

変換は `packages/server/src/sheets/values.ts` に集約し、次の取り決めに従う。

- **API の値**: 入出力とも Parse の JSON 形式（`{"__type":"Date","iso":...}` など）で、JavaScript の `Date` は使わない。例外として、行単位の変換では `createdAt` / `updatedAt` を ISO 文字列で受け渡す（§4.1）。
- **Sheets API の設定**: ネイティブ値の区別を保つため、読み取りは `valueRenderOption=UNFORMATTED_VALUE`、書き込みは `valueInputOption=RAW` を前提とする。API の呼び出しは `packages/server/src/sheets/client.ts` に集約する。
- **空セル**: `type` にかかわらず「値なし」（キー自体を返さない）とする。空文字列も空セルになるため、読み出すと値なしになる。
- **`type` があるカラム**: 書き込みで値の型が一致しなければ 111。読み出しでは、手作業の編集に備えて次の表記も受け付ける。
  - `string`: 数値・真偽値のセルは文字列にする（`123` → `"123"`、TRUE → `"TRUE"`）。文字列は JSON・日時・数値に見えてもそのまま返す。
  - `number`: 10 進表記の文字列（`"42"`、`"1e3"`）。桁区切りは不可。
  - `boolean`: 文字列の `TRUE` / `FALSE`（大文字小文字は問わない）。
  - `date`: 日付のみ、またはタイムゾーンなしの ISO 8601。どちらも UTC とみなす。シートの日付書式セルは数値（シリアル値）で届き、タイムゾーンを決められないため変換エラーとする。
- **`type` が無いカラム**: 数値や真偽値に見える文字列（`"007"`、`"TRUE"`）は変換せず文字列のまま返す。`Date` とみなすのはタイムゾーン付きの日時だけで、日付のみの文字列は文字列とする。`__type` が既知なのに必須項目が欠けている JSON も元の文字列のまま返す。
- **`__type` 付きの値**: `Pointer` / `File` / `GeoPoint` は上表の項目だけを保存する。`File` の `url` は省略できる（Parse の REST 形式に合わせる）。`GeoPoint` は緯度 ±90、経度 ±180 の範囲とする。日時は UTC に変換した年が 4 桁に収まるものだけを受け付ける。未知の `__type` は通常のオブジェクトとして扱う。配列・オブジェクトの中の値にも同じ検証と正規化を適用し、中の `null` はそのまま残す。入れ子は最上位を除いて 100 段までとする。
- **変換できないセル**: 1 セルの不備でシート全体を読めなくしないため、行の読み出しは該当カラムを除いた値と、エラーになったカラムの一覧を返す。エラーにセルの内容は含めない。

既定シート（§2.3〜§2.5）の定義と準備は `packages/server/src/sheets/default-sheets.ts` に集約し、次の取り決めに従う。

- **カラムの順序**: 新しく作るシートは §2.1 の順に予約カラムを置き、その右に各節の表の順で固有カラムを並べる。カラムは名前で識別するため、既存のシートの順序は問わない。
- **不足カラムの補完**: 予約カラムと固有カラムのうち、見出しに無いものだけを §2.1 の「カラムの追加」に従って追加する。既存のカラムは、2 行目のメタデータが各節の表と違っていても変更しない。データ行も変更しないため、追加したカラムの値は空のままになる（`objectId` の無い行は §2.1 の「識別できない行」になる）。
- **見出しの無い既存のシート**: 完全に空なら見出しを書き、データだけがあれば 142 とする（§2.1）。
- **API の設定との関係**: `allow_create_sheet_via_api` と `allow_add_column_via_api` は適用しない。
- **途中で失敗したとき**: 処理済みのシートは戻さずにエラーを返す。再実行すると不足分だけを補完し、揃っていれば何も書き込まない。

### 2.3 `_Users`

`objectId, username, email, emailVerified, _password_hash, authData, createdAt, updatedAt` + ACL カラム。

| カラム | メタデータ |
|---|---|
| `username` | `{"type":"string","required":true,"unique":true}` |
| `email` | `{"type":"string","unique":true}` |
| `emailVerified` | `{"type":"boolean"}` |
| `_password_hash` | `{"type":"string"}` |
| `authData` | `{"type":"object","unique":true}` |

- `email`: Parse と同じく省略できる。一意性は値がある行の間だけで判定する。
- `emailVerified`: 確認メールを送ったユーザーだけ FALSE で始まり、それ以外は空欄にする。FALSE のユーザーは `verify_user_emails` が true のときにログインできない（§6.1）ため、既定値は設けない。以前の版で作ったシートの 2 行目に `"default":false` が残っていると、空欄にすべき行も FALSE になるので、手作業で外す（既存のメタデータは自動では変更しない。§2.1）。
- `_password_hash`: `pbkdf2-sha256$<iterations>$<salt>$<hash>` 形式（詳細は §6.1）。レスポンスには含めない。`authData` だけで登録したユーザーは持たないため、必須にしない。
- `authData`: `{"auth0": {"id": "<sub>"}}` のような JSON。同じ `sub` のユーザーが重複しないよう、一意とする。以前の版で作ったシートの 2 行目に `"unique":true` が無ければ、手作業で加える（既存のメタデータは自動では変更しない。§2.1）。
- 既定 ACL: 本人のみ `update` / `delete`、`_public_read` は TRUE（Parse 準拠）。

### 2.4 `_Groups`

`objectId, name, users, groups, createdAt, updatedAt` + ACL カラム。

| カラム | メタデータ |
|---|---|
| `name` | `{"type":"string","required":true,"unique":true}` |
| `users` `groups` | `{"type":"array","default":[]}` |

- `name`: 一意。ACL の `_groups_*` から参照されるキー。
- `users`: メンバーの objectId の JSON 配列。
- `groups`: 子グループ名の JSON 配列（Parse の Role 継承に対応。初期は 1 段のみ解決）。API では Parse に合わせて `roles` と呼ぶ（§4.2）。
- API で付ける `name` は、`ACL` のキーに書ける文字（英数字・`_`・`-`・半角スペース。§3.1）に限る。シートで直接付けた名前は制限しない。
- グループは名前で参照されるため、`name` の変更や削除をしても、ACL や他のグループの `groups` に残る以前の名前は書き換えない。同じ名前のグループを作ると、残っている参照による権限がそのまま有効になる。

継承の向きは Parse の Role と同じで、子グループのメンバーが親グループの権限を得る。親のメンバーは子の権限を得ない。

| `name` | `users` | `groups` |
|---|---|---|
| `admins` | `["userA00001"]` | `[]` |
| `editors` | `["userB00001"]` | `["admins"]` |
| `viewers` | `["userC00001"]` | `["editors"]` |

- `userA00001` は `admins` と、`admins` を子に持つ `editors` に所属する。`viewers` は 2 段先なので含まない。
- `userB00001` は `editors` と `viewers` に所属する。`admins` には所属しない。
- `userC00001` は `viewers` だけに所属する。

解決の細則:

- `groups` にある存在しないグループ名は無視する。循環や自己参照があっても 1 段で止まる。
- `name` が無い行は無視する。`users` / `groups` が配列でなければ空として扱う。
- シートの直接編集で同じ `name` の行が複数できた場合は、どの行のメンバーもそのグループに所属する。

### 2.5 `_Files`

`objectId, name, originalName, url, size, contentType, storageKey, provider, createdAt, updatedAt` + ACL カラム。

| カラム | メタデータ |
|---|---|
| `name` | `{"type":"string","required":true,"unique":true}` |
| `originalName` | `{"type":"string"}` |
| `url` | `{"type":"string","required":true}` |
| `size` | `{"type":"number"}` |
| `contentType` | `{"type":"string"}` |
| `storageKey` `provider` | `{"type":"string","required":true}` |

- `name`: ハッシュ化したファイル名（`storageKey` と同じ。API の `:fileName` に対応）。
- `originalName`: アップロード時のファイル名。
- `url`: ストレージ直結の配信 URL。
- 既定 ACL: アップロードしたユーザーの read のみ（`_users_read` にその objectId）。マスターキーでアップロードした行は、どの主体にも権限を付けない。`default_acl` は使わない（§3.3）。

## 3. ACL

### 3.1 Parse ACL とカラムの対応

Parse の ACL は `read` / `write` の 2 種類、SheetDB は `read` / `update` / `delete` の 3 種類を持つ。

```json
{
  "*":            { "read": true },
  "u7Hk2mQp9a":   { "read": true, "write": true },
  "role:editors": { "read": true, "write": true }
}
```

上記は次のように保存する。

| カラム | 値 |
|---|---|
| `_public_read` | TRUE |
| `_public_update` / `_public_delete` | FALSE |
| `_users_read` / `_users_update` / `_users_delete` | `["u7Hk2mQp9a"]` |
| `_groups_read` / `_groups_update` / `_groups_delete` | `["editors"]` |

- 書き込み: `write: true` → update と delete の両方に付与。
- 読み出し: update と delete が両方あれば `write: true`。片方だけの場合（シート上で直接編集されたケース）は `write: false` とし、SheetDB 拡張として `update` / `delete` キーをそのまま返す。
- `role:` プレフィックスは Parse 互換のため受け付け、内部では `_Groups.name` に対応させる。

`"*"` の `write` も同様に `_public_update` と `_public_delete` の両方へ展開する。

変換の細則:

- 入力でも拡張キー `update` / `delete` を受け付け、`write` と併記された場合は拡張キーを優先する（`{"write":true,"delete":false}` は update のみ）。
- 入力のキーは `*`、10 文字英数字の objectId、`role:<グループ名>` のみ。グループ名は Parse SDK の `Parse.Role` と同じく英数字・`_`・`-`・半角スペースとする。不正なキーと未知の権限名は 142、真偽値でない値は 111 を返す。
- 出力では許可の無い `read` と、権限を 1 つも持たない主体を省略する。片方だけの場合は `{"write":false,"update":true,"delete":false}` のように両方の拡張キーを返す。
- 配列カラムは重複を除き、文字コード順に並べて保存する。
- 欠けている、または型の合わない ACL カラムは権限なしとして扱う。`_users_*` に objectId の形式でない値（`*` や `role:x` など）があっても、`ACL` には含めない。
- `_groups_*` に入力で使えない文字を含むグループ名があっても、評価では有効なので `ACL` に含めて返す。その `ACL` をそのまま送り返すと 142 になる。
- レスポンスでは ACL カラムを `ACL` に置き換える。権限が 1 つも無い行は `ACL: {}` を返す。シートに `ACL` という名前のカラムがあっても、その値は返さない。

### 3.2 評価順序

1. マスターキー付きなら許可。
2. `_public_<op>` が TRUE なら許可。
3. 認証済みユーザーが所属するグループ名が `_groups_<op>` に含まれれば許可。
4. ユーザーの objectId が `_users_<op>` に含まれれば許可。
5. それ以外は拒否（読み取りクエリでは結果から除外、単体取得・更新・削除では 101 を返す）。

グループ所属は `_Groups` キャッシュから解決し（継承の向きは §2.4）、セッションごとにリクエスト内でメモ化する。

- `_Groups` の読み取りも §5.2 のフローに従う。シートを直接編集した所属の変更は、キャッシュが更新されるまで反映されない。
- 所属の解決では `_Groups` の行自身の ACL を評価しない。グループを読めないユーザーにも、所属による権限は与える。
- `_Groups` シートが無ければ所属なしとする。読み取りに失敗した場合は、所属なしとはせずリクエストをエラーにする。

評価の細則:

- 匿名のリクエストは `_public_<op>` だけで判定する。無効または期限切れのセッショントークンは匿名として扱わず 209 を返す（§6.1）。
- グループ名と objectId は、大文字と小文字を区別して完全一致で比べる。
- 欠けている、または型の合わない ACL カラムはその主体の権限なしとし、残りの主体の判定は続ける。
- 評価する主体（マスターキーの有無、ユーザー、所属グループ）はリクエスト内で 1 度だけ解決する。マスターキー付きと匿名のリクエストでは、グループ所属を解決しない。
- 単体操作の拒否は、行が存在しない場合と同じ 101（HTTP 404）とし、行の存在を漏らさない。
- クエリでは同じ判定を SQL の条件で行う（§4.3）。評価器と SQL の結果は一致させる。

### 3.3 新規オブジェクトの既定 ACL

リクエストに `ACL` が無い場合、設定 `default_acl` を適用する。既定値は Parse Server 準拠の `{"*":{"read":true,"write":true}}`（`_public_read` / `_public_update` / `_public_delete` がすべて TRUE。要件 §12 #13）。`_Users`、`_Groups`、`_Files` の新規行には使わず、以下の細則のとおりとする。

適用の細則:

- `ACL` が送られた場合はそれだけを使い、既定 ACL と結合しない（`_Users` の本人の権限を除く）。空の `{}` は、マスターキー以外に権限の無い行になる。
- `ACL: null` は、`ACL` が無い場合と同じ扱いにする（Parse Server 準拠）。
- 既定 ACL で作成者に権限を付与することはしない（Parse Server 準拠）。`default_acl` に作成者を表す特別なキーは無く、使えるキーは §3.1 の入力と同じ。
- `_Users` の既定は `{"*":{"read":true},"<本人の objectId>":{"read":true,"write":true}}` とし、`default_acl` は使わない。本人の `read` も付けるので、後から public read を外しても本人は読み取れる。
- `_Users` の作成で `ACL` が送られた場合は、`{}` や本人の権限を外す指定であっても、本人の `read` / `write` を必ず加える（Parse Server 準拠）。本人以外は送られた内容だけを使い、public read は補わない。
- `_Groups` にも `default_acl` を使わない。`POST /roles` は `ACL` を必須とし（Parse 準拠）、マスターキーで省略した場合だけ `{"*":{"read":true}}`（変更と削除はマスターキーのみ）とする。誰でも `users` を書き換えられるグループがあると、そのグループに与えた権限を誰でも得られるため。
- `_Files` にも `default_acl` を使わない。public read にすると、`GET /classes/_File` で誰でも配信 URL の一覧を取得でき、ハッシュ名で URL を推測不能にした意味が無くなるため。update と delete は、API から更新・削除できない（§4.2）ので誰にも付けない。
- `default_acl` の値が不正な場合は、既定値で代用せず内部エラー（コード 1）にする。ログにはキー名だけを残し、値は出さない。

## 4. Parse 互換 API

### 4.1 共通

- ベースパスは `/parse`。実行時の設定（Secret、D1、環境変数）では変えられない。変えるには、`packages/server/src/index.ts` で `createApp({ parseBasePath })` に値を渡してビルドし直す。`/classes`、`/users`、`/roles`、`/files` で始まる値は、バッチの要素のパス（§4.2）と区別できないため、起動時にエラーにする。Parse SDK の `serverURL` に `https://<host>/parse` を設定する。
- ヘッダー:
  - `X-Parse-Application-Id`: 必須。Secret `APPLICATION_ID` と一致しなければ 403（code 119）。未定義のルートでも先に検証する。
  - `X-Parse-REST-API-Key`: 任意。`require_rest_api_key` が true のときだけ Secret `REST_API_KEY` と照合し、欠落・不一致は 403（code 119）。false のときは送られてきても照合しない。マスターキーを送った場合も省略できない。JavaScript SDK は REST API キーを送らないため、必須化すると SDK 側でヘッダーを追加する設定が必要になる。
  - `X-Parse-Master-Key`: 任意。Secret `MASTER_KEY` と一致すれば ACL をバイパスし、不一致は 403（code 119）。詳細は §6.4。
  - `X-Parse-Session-Token`: セッション。
  - `X-Parse-Revocable-Session`: 受け付けるが常に revocable。
- キーの比較はすべてタイミング安全に行う。
- パスの末尾の `/` は、ルートを選ぶ前に 1 つだけ取り除く（`/schemas/` は `/schemas` と同じ）。JavaScript SDK の `Parse.Schema.all()` が `/schemas/` を呼ぶため。バッチの要素のパスも同じ。Parse Server と同じく、`GET /classes/:className/` は一覧になる。
- JavaScript SDK が本文に `_ApplicationId` などを含めて POST する形式にも対応する。ルートを選ぶ前に、次の規則で通常のリクエストに直す。
  - 対象は `Content-Type` が `text/plain` または `application/json` の POST で、本文が次のいずれかの項目を含む JSON オブジェクトの場合。それ以外の本文は変更しない。
  - 認証前にメモリへ読み込む本文は 20 MiB まで（Parse Server の `maxUploadSize` の既定値相当）。超えた場合、`X-Parse-Application-Id` ヘッダーがあれば本文を変更せずに渡し、無ければ 413（code 142）で拒否する。そのため SDK が Base64 で送るファイルは約 15 MiB が上限になり、それより大きいファイルはヘッダー認証でバイナリのまま送る。
  - `_ApplicationId`、`_RestAPIKey`、`_MasterKey`、`_SessionToken`、`_RevocableSession`、`_InstallationId`、`_ClientVersion` は対応するヘッダーに移す。ヘッダーにも値があればヘッダーを優先する。
  - `_ContentType`（Base64 で送るファイルの MIME タイプ）はリクエストの情報としてルートに渡す。`/files/:fileName` で省略されていれば `application/octet-stream` を渡す。受け渡しに使う内部用のヘッダーは、クライアントが送ってきても取り除く。本文は JSON のままとする。
  - `/files/:fileName` への POST に `X-Parse-Application-Id` ヘッダーがあれば、本文はファイルの内容とみなし、JSON でもこの変換をしない（Parse Server 準拠）。
  - `_JavaScriptKey`、`_context`、`_noBody` は取り除いて無視する。
  - `_method` は `GET` / `POST` / `PUT` / `DELETE` を受け付け、それ以外は 142。`GET` と `DELETE` では残りの項目をクエリパラメータに移す（文字列以外は JSON 文字列にする。同名のパラメータが URL にあれば URL を優先する）。
- CORS はベースパス配下に適用する。認証情報は Cookie を使わずに送られるため、全オリジン（`*`）を許可し、資格情報付きのリクエストは許可しない。許可するメソッドは GET / POST / PUT / DELETE / OPTIONS、許可するヘッダーは上記の `X-Parse-*` と `X-Parse-Installation-Id`、`X-Parse-Client-Version`、`Content-Type`。プリフライトは認証なしで応答し、エラーのレスポンスにも CORS ヘッダーを付ける。
- レスポンスの日時は `createdAt` / `updatedAt` は ISO 文字列、その他は `{"__type":"Date","iso":"..."}`。
- エラーは `{"code": <number>, "error": "<message>"}`。
- 例外として、ベースパス外のルート直下に監視用の `GET /health` と、API ドキュメントの `GET /docs`、`GET /openapi.json`（§4.2）、セットアップ画面の `/setup`（§8.2、トークンで保護）を置く。いずれもヘッダーは不要。`/health` は `{"status":"ok"}` を返し、D1 や Google API の状態は確認しない。JavaScript SDK（`Parse.getServerHealth()`、`saveEventually()` の再送）のため、同じ応答をベースパス配下の `/health` でも返す。こちらは他のルートと同じくヘッダーを検証する。

### 4.2 エンドポイント

| メソッド | パス | 内容 |
|---|---|---|
| POST | `/classes/:className` | 作成。`objectId`、`createdAt` を返す |
| GET | `/classes/:className` | クエリ |
| GET | `/classes/:className/:objectId` | 単体取得 |
| PUT | `/classes/:className/:objectId` | 更新。`updatedAt` を返す |
| DELETE | `/classes/:className/:objectId` | 削除（行を空欄化）。削除済み・存在しない場合は 101 |
| POST | `/users` | サインアップ（`username` / `password` または `authData`） |
| GET, POST | `/login` | ログイン。`sessionToken` を返す |
| POST | `/logout` | セッション削除 |
| POST | `/requestPasswordReset` | パスワードリセットメールの送信（`email`） |
| POST | `/verificationEmailRequest` | メール確認メールの再送（`email`） |
| GET, POST | `/apps/:appId/request_password_reset` | リセットリンク先のフォームと新パスワードの受け付け |
| GET | `/apps/:appId/verify_email` | メール確認リンク先 |
| GET | `/users/me` | セッションのユーザー |
| GET, PUT, DELETE | `/users/:objectId` | ユーザー操作（`_Users` に対する ACL を適用） |
| GET | `/users` | ユーザー一覧（クエリ） |
| POST, GET | `/roles` | グループ作成・一覧（`_Groups`） |
| GET, PUT, DELETE | `/roles/:objectId` | グループ操作 |
| POST | `/files/:fileName` | アップロード。`{"name","url"}` を返す（`name` はハッシュ化後のファイル名、`url` はストレージ直結） |
| DELETE | `/files/:fileName` | 削除（マスターキー必須、Parse 準拠）。`:fileName` はハッシュ化後のファイル名 |
| POST | `/_sheetdb/setup/token` | セットアップトークンの発行（マスターキー必須、§8.2） |
| GET | `/_sheetdb/setup/status` | セットアップの状態（マスターキー必須、§8.2） |
| POST | `/batch` | 最大 50 リクエストの一括実行 |
| GET | `/sessions/me` | 現在のセッション |
| GET | `/health` | ヘルスチェック（ベースパス外。ベースパス配下でも同じ応答を返す） |
| GET | `/docs` | API ドキュメントの画面（ベースパス外） |
| GET | `/openapi.json` | OpenAPI 3.1 の文書（ベースパス外） |
| GET | `/schemas`, `/schemas/:className` | ヘッダー行とメタデータ行から作るスキーマ（マスターキー必須） |
| POST | `/_sheetdb/cache/invalidate` | キャッシュの無効化（マスターキー必須） |
| GET | `/_sheetdb/cache/status` | キャッシュの状態（マスターキー必須） |
| GET | `/scriptlog` | D1 に保存したログ（マスターキー必須、§10.5） |

`objectId`、`createdAt`、`updatedAt` はサーバーが値を決める。`createdAt` と `updatedAt` は、作成・更新のリクエストに含まれていてもエラーにはせず、取り除いて無視する。作成時の `objectId` はマスターキー付きの場合だけ指定でき、それ以外は 105 とする。更新時の `objectId` は、パスと異なる場合は 105 とし、同じなら無視する。作成時は `createdAt` と `updatedAt` に同じ時刻を設定し、更新時は `updatedAt` だけを書き換える。

オブジェクトを返すエンドポイントは、`packages/server/src/acl/response.ts` の共通関数で行の値をレスポンスに変換する。

- `_` 始まりのカラムは、`_password_hash` や未知のものも含めてすべて除く。マスターキーでも、`keys` で指定しても返さない。対象は最上位のカラムだけで、値の中の `__type` などは残す。
- `objectId`、`createdAt`、`updatedAt`、`ACL` は、`keys` / `excludeKeys` の指定にかかわらず返す（Parse 準拠）。日時は ISO 8601 文字列で返す。
- `keys` と `excludeKeys` の両方に含まれるフィールドは返さない。
- `keys` の `author.name` のようなドット区切りの指定は、`author` 全体を返す。`excludeKeys` のドット区切りの指定は無視する。
- `_Users` の行は、`include` で展開した場合も含めて `userToParseObject()` で変換する。`email` と `authData` は本人とマスターキーにだけ返す（Parse Server の `protectedFields` の既定に準拠）。

作成 `POST /classes/:className` は次のように処理する。

- 成功すると 201 で `{ objectId, createdAt }` を返し、`Location` に作成したオブジェクトのパス（`<ベースパス>/classes/<クラス名>/<objectId>`）を設定する。
- 本文は `Content-Type: application/json` の JSON オブジェクトとする。JSON として解釈できない本文は 142、それ以外の `Content-Type` は 142（HTTP 415）、オブジェクトでない JSON は 111。
- 作成に権限は要らないが、無効なセッションは匿名として扱わず 209 とする。
- `_` 始まりのキーは、マスターキー付きでも 105 とする（ACL カラムや `_password_hash` を直接書けないようにするため）。権限は `ACL` で指定し、省略時は §3.3 の既定 ACL を適用する。§4.1 の `_ApplicationId` などは、ルートに届く前に取り除かれるので該当しない。
- マスターキー付きで指定された `objectId` は、形式（10 文字の英数字）が不正なら 142（文字列でなければ 111）、同じシートで使用済みなら 142 とする。
- シートが無ければ、書き込みと同じ直列化の中で作成する（§5.3）。`allow_create_sheet_via_api` が false なら 141。

単体取得 `GET /classes/:className/:objectId` は次のように処理する。

- クラス名、`objectId` の形式、セッション、行の有無、ACL の順に調べる。使えないクラス名は 103、無効なセッションは 209、それ以外で返せないもの（形式の誤った `objectId`、存在しないクラスや行、読み取り権限の不足）はすべて 101 とする。
- `_` 始まりのクラス名は `_User` と `_Role` だけを受け付け、後述のとおり `/users` と `/roles` で処理する。`_File` は、後述のとおり取得と検索だけを受け付ける。それ以外は、`_Users` や `_Files` のようなシート名での指定も含めて、どのメソッドでも 103 とする。
- `keys` と `excludeKeys` はカンマ区切りで指定する。空文字列は指定なしとして扱う。
- `include` で Pointer を展開する（§4.3）。不正なパスは、対象のオブジェクトを返せるときに 102 とする。

検索 `GET /classes/:className` は次のように処理する。クエリの解釈は §4.3 に従う。

- 200 で `{ results }` を返す。`count=1` なら `count` を加える。
- クラス名（103）、セッション（209）、クエリパラメータと `where`（102）の順に調べてから、キャッシュを検索する。同じパラメータの重複は、これらより先に 111 とする。
- 使えるクラス名は単体取得と同じ。存在しないクラスは、エラーにせず空の結果（`count=1` なら `count: 0`）とする。不正な `where` は、クラスが無くても 102 とする。
- 読み取り権限の無い行は、`results` にも `count` にも含めない。
- `_User` の検索（`/users`）では、マスターキー以外が `where` か `order` に `email` や `authData` を使うと 102 とする。本人以外には返さない値で、結果の有無や並び順から推測できてしまうため。応答の `email` と `authData` は、行ごとに本人かどうかを判定して除く。
- SDK が送る `_method: "GET"` の POST も、§4.1 の変換により同じ処理になる。
- `include` で、結果の各オブジェクトの Pointer を展開する（§4.3）。展開の上限は、結果全体で 1 つとして数える。不正なパスは、シートや結果の有無にかかわらず 102 とする。

ファイルのメタ情報は、`_File` クラスとして `_Files` シート（§2.5）から読み取る。

- `GET /classes/_File` と `GET /classes/_File/:objectId` は、一般のクラスの検索・単体取得と同じクエリと ACL で処理する。マスターキーは ACL をバイパスする。応答のフィールドは `_Files` のカラムと同じで、`storageKey` と `provider` も含む。
- POST、PUT、DELETE は、マスターキー付きでも本文を検証せずに 119（HTTP 400）とする。アップロードと削除には `/files` を使う。
- `include` とサブクエリの対象にはできない。
- ファイルの本文は返さない。`url` はストレージ直結の配信 URL で、`GET /files/:fileName` は未定義のルート（119、HTTP 404）とする。

サインアップ `POST /users` は次のように処理する。照合と保存の手順は §6.1 を参照。

- 成功すると 201 で `{ objectId, createdAt, sessionToken }` を返す。メールが未確認のためログインできないユーザー（§6.1）には `sessionToken` を返さない。`Location` に作成したユーザーのパス（`<ベースパス>/users/<objectId>`）を設定する。
- `_` 始まりのキーは、マスターキー付きでも 105 とする。権限は `ACL` で指定する（§3.3）。その他のフィールドは保存し、カラムが無ければ `allow_add_column_via_api` に従って追加する。
- `objectId` の指定は `/classes` での作成と同じ扱いとする。マスターキーが無ければ 105、形式が不正なら 142（文字列でなければ 111）、使用済みなら 142。
- `username` が無いか空なら 200、`password` が無いか空なら 201。文字列でなければ 111。
- `email` は省略でき、空文字列と `null` も省略として扱う。形式が不正なら 125。確認メールを送れるよう、送信時（§6.3）と同じ形式で検証する。
- `emailVerified` には真偽値か `null`（指定なしと同じ）だけを受け付け、原子操作を含むその他の値は 111 とする。マスターキー付きの場合だけ指定でき、それ以外は 119 とする（メールの確認を回避できないようにするため）。
- `authData.auth0` があれば、`username`、`password`、`email` を使わずに Auth0 で認証する（§6.2）。一致するユーザーがいれば、200 で本人向けのユーザー情報と `sessionToken` を返す。いなければ作成し、上の 201 の応答に `username` を加えて返す。空の `authData`（`{}`）と `null` は指定なしとして扱う。
- セッショントークンが送られてきても検証しない。

更新 `PUT /classes/:className/:objectId` は次のように処理する。

- クラス名、`objectId` の形式、セッション、本文のキー、行の有無、ACL の順に調べる。返すコードは単体取得と同じで、更新権限の不足も 101 とする。本文が JSON オブジェクトであることは、これらより先に調べる。
- 権限はキャッシュの行で判定する。シートが未取得なら取り込んでから判定する。その後に行が削除されていた場合は、書き込み時に 101 となる。
- `_` 始まりのキーは、マスターキー付きでも 105 とする。
- `ACL` を送ると 9 カラムすべてを置き換える。変更に必要なのは更新権限だけとする（Parse 準拠）。省略時と `null` では変更しない。
- 成功すると 200 で `{ updatedAt }` を返す。原子操作（`__op`）を指定したフィールドは、適用後の値も返す（Parse 準拠）。`Delete` したフィールドは含めない。読み取り権限が無くても、この値は返す。
- 本文が `{}` なら `updatedAt` だけを更新する。

削除 `DELETE /classes/:className/:objectId` は次のように処理する。

- 成功すると 200 で空のオブジェクト `{}` を返す（Parse 準拠）。
- 調べる順序とエラーは単体取得と同じで、権限は `delete` で判定する。権限の不足は 101 とし、行の有無を明かさない。読み取り権限の有無は問わない。
- ACL はキャッシュの行で判定し（§5.3）、行の有無は書き込みの直列化の中でシートを読んで確かめ直す。キャッシュに残っていてもシートで空欄になっていれば 101 とするため、同時の DELETE で成功するのは 1 件だけになる。
- 行の空欄化とキャッシュからの削除は `SheetWriter` が行う（§5.3）。ルートはキャッシュを変更しない。

グループの `/roles` は、`_Groups` シートに対して次のように処理する。

- 応答の形は Parse の `_Role` に合わせ、`groups` カラムを `roles` として返す。`users`（ユーザーの objectId）と `roles`（グループ名）は、Parse の Relation ではなく文字列の配列で返す。空のセルは `[]` とする。Relation は第 2 フェーズで扱う。
- 作成・更新では `name`、`ACL`、`users`、`roles`（別名 `groups`。両方を送ると 142）と、独自のフィールドを受け付ける。`users` は objectId か `_User` の Pointer、`roles` はグループ名か `_Role` の Pointer の配列とし、重複を除いて保存する。
- `users` と `roles` の操作は、`AddRelation` / `Add` / `AddUnique` を `AddUnique`、`RemoveRelation` / `Remove` を `Remove` として適用する。`Delete` は空の配列にする。追加と削除を 1 回にまとめる `Batch` など、ほかの操作は 119 とする。
- 新しい `Parse.Role` や `createWithoutData()` で作った `Parse.Role` では、`role.getUsers().add(user)` と `role.save()` がそのまま使える。サーバーから取得した `Parse.Role` では、`users` が配列なので `getUsers()` は使えない。代わりに `role.addUnique("users", user)` などを使う。
- `_User` の Pointer が指すユーザーの有無は確かめない。`_Role` の Pointer は `_Groups` のキャッシュでグループ名に直し、指すグループが無いか読み取れなければ 142 とする。
- `POST /roles` は `name` と `ACL` を必須とし、どちらかが無ければ 142 とする。マスターキーでは `ACL` を省略できる（§3.3）。作成自体に権限は要らない（Parse Server の既定に準拠）。成功すると 201 で `objectId` と `createdAt` だけを返し、`Location` に作成したグループのパスを設定する。
- `name` の重複は、書き込みの直列化の中で調べて 142 とする（Parse Server の 137 は使わない。§4.5）。所属グループは名前で解決するため、同じ名前のグループを作れると他のグループの権限を得られてしまう。そのため、`name` の必須と一意は、シートの 2 行目のメタデータから外されていても API で検査する。
- `GET /roles` は `{"results": [...]}` を返し、`/classes` の検索と同じパラメータに対応する（§4.3）。読み取れないグループは、結果にも `count` にも含めない。`where` の `users` と `roles` には Pointer も指定できる。`include` は独自のフィールドの Pointer だけを展開し、文字列の配列である `users` と `roles` は展開しない。サブクエリの中で `_Role` を対象にするときは、読み替えを行わないため、`where` にカラム名（`groups`）と保存形式の値を使う。
- `/roles/:objectId` で調べる順序と 101 の扱いは `/classes` と同じで、権限は GET が `read`、PUT が `update`、DELETE が `delete` で判定する。PUT は、SDK が持つ Relation を配列で上書きしないよう、操作の結果を含めず `updatedAt` だけを返す。

アップロード `POST /files/:fileName` は次のように処理する。保存の流れは §7 を参照。

- 成功すると 201 で `{ url, name }` を返し、`Location` に `url` と同じストレージ直結の URL を設定する（Parse 準拠）。
- 有効なセッションかマスターキーを必須とする（Parse Server の `fileUpload` の既定に準拠）。トークンが無ければ 206、無効なら 209。
- 本文はファイルの内容そのもの、または JavaScript SDK が送る `{ "base64": "..." }`とする。どちらかは `X-Parse-Application-Id` の場所で決め（Parse Server 準拠）、ヘッダーなら JSON も含めて本文をそのまま保存し、本文（`_ApplicationId`、§4.1）なら Base64 をデコードする。SDK の `fileData`（メタデータとタグ）は無視する。
- MIME タイプは `Content-Type`（SDK の形式では `_ContentType`）を使い、無ければ `application/octet-stream` とする。
- `max_file_size_bytes` を超えれば、保存せずに 129（HTTP 413）。`Content-Length` があればその値で判定する。無ければ、ストレージへの保存に長さが必要なため、上限までメモリに読み込んで判定する。
- 空のファイルは 130。`:fileName` から使えない文字（§7）を除いて何も残らなければ 142。
- ストレージへの保存か `_Files` への記録に失敗したら 130 とし、原因はログにだけ残す（`file_upload_failed`、後始末の失敗は `file_cleanup_failed`。§10）。設定の不足は、保存を始める前に内部エラー（コード 1）とする。

削除 `DELETE /files/:fileName` は次のように処理する。処理の順序は §7 を参照。

- 成功すると 200 で `{}` を返す。
- マスターキーを必須とする（Parse Server 準拠）。無ければ 119（HTTP 403）。マスターキーは ACL をバイパスするため、`_Files` の行の ACL は関与しない。
- `:fileName` は `_Files` の `name` と完全に一致するものだけを対象とする。該当する行が無ければ、101 ではなく 153（HTTP 400、`File not found.`）とする。Parse Server がファイルの削除の失敗をすべて 153 で返すのに合わせる。削除済みのファイルの再削除も同じ。
- ストレージからの削除か `_Files` の行の空欄化に失敗したら 153 とし、原因はログにだけ残す（`file_delete_failed`、§10）。行の `provider` が未知か、`storageKey` がハッシュ名の形式でない場合も 153 とし、何も削除しない。保存先の設定と `spreadsheet_id` の不足は、削除を始める前に内部エラー（コード 1）とする。
- JavaScript SDK の形式（`POST` + 本文の `_method: "DELETE"`、§4.1）も受け付ける。`X-Parse-Application-Id` ヘッダーを付けた POST は、本文がファイルの内容になるためアップロードとして扱う。

ログインと、現在のセッションに関するエンドポイントは次のように応答する（成功時はすべて 200）。

- `/login`: GET はクエリ文字列、POST は JSON で `username`（または `email`）と `password` を受け取る。応答は本人向けのユーザー情報に `sessionToken` を加えたもの。照合の手順は §6.1 を参照。
- `/logout`: 送られたトークンのセッションだけを失効させ、`{}` を返す。
- `/users/me`: 本人向けのユーザー情報に、送られたトークンを `sessionToken` として加えて返す（Parse 準拠）。本人の行なので ACL は評価しない。ユーザーが `_Users` に存在しなければ 209。
- `/sessions/me`: `sessionToken`、`user`（`_User` への Pointer）、`createdAt`（ISO 8601 文字列）、`expiresAt`（Parse の Date 型）、`restricted: false` を返す。D1 `sessions` に無い `objectId`、`updatedAt`、`createdWith`、`installationId` は返さない。
- `/logout`、`/users/me`、`/sessions/me` は、トークンが無ければ 206、無効または期限切れなら 209 とする。対象をトークンで決めるため、マスターキーがあってもトークンを必須とし、検証する。

ユーザーの一覧と、`/users/:objectId` は次のように処理する。ここに無い点は `/classes` の対応する操作と同じで、`_Users` の ACL を適用する。

- 一覧 `GET /users`: `GET /classes/:className`（上記）と同じ処理で `_Users` を検索する。`where` と `order` の `email` と `authData` の制限、応答での除外も同じ。
- 取得 `GET /users/:objectId`: 読み取り権限が無い場合も 101 とする。`include` も使える。
- 更新と削除は、本人のセッションかマスターキーを必要とする。それ以外は、ACL で許可されていても 206 とする（Parse 準拠）。行を探す前に判定し、ユーザーの有無を明かさない。本人でも、ACL の `update` / `delete` が無ければ 101 とする。
- 更新 `PUT /users/:objectId`: `{ updatedAt }` と、原子操作を適用したフィールドの値を返す。`password`、`username`、`email` を変えたときの処理は §6.1 と §6.3 を参照。
  - `username` が空文字列か `null` なら 200、`password` が空文字列か `null` なら 201。どちらも原子操作は使えない（111）。
  - `email` の形式が不正なら 125。空文字列、`null`、`Delete` 操作なら削除する。
  - `username` の重複は 202、`email` の重複は 203。書き込み時の `unique` の判定（§5.3 の 142）を変換するため、`_Users` の 2 行目から `unique` を外すと検出しない。
  - `authData` はマスターキー付きの場合だけ変更でき、それ以外は空の `{}`、`null`、原子操作でも 252 とする（検証していない外部アカウントを結び付けられないようにするため）。
  - `emailVerified` はマスターキー付きの場合だけ変更でき、それ以外は `null` でも 119 とする（メールの確認を回避できないようにするため）。真偽値と `null`（空欄にする）だけを受け付け、原子操作を含むほかの値は 111 とする。
  - `ACL` を送ると 9 カラムすべてを置き換えるが、本人の `read` / `write` は必ず加える（Parse 準拠）。マスターキー付きなら、送られた内容だけを使う。
- 削除 `DELETE /users/:objectId`: ユーザーの全セッションとメールトークンを失効させ、行を空欄にする。セッションは、途中で作られたものを残さないよう、行の削除の前後で 2 回失効させる。行の削除後は、キャッシュからも行が消えたことを確実にする。どちらかに失敗したら内部エラーにする。後始末は行が既に無い場合も行うので、マスターキーで再送すれば（応答は 101）完了する。`_Groups` の `users` に残る objectId は取り除かない。

メールの送信を依頼するエンドポイントと、メールのリンク先のページは次のように応答する。トークンの扱いは §6.3 を参照。

- `/requestPasswordReset`: 200 で `{}` を返す。該当するユーザーがいなくても同じ応答とし、マスターキー付きの場合だけ 205 を返す。
- `/verificationEmailRequest`: 200 で `{}` を返す。該当するユーザーがいなければ 205。確認済みなら送らずに 200。`verify_user_emails` が false なら、ユーザーを探さずに 119。
- どちらも `email` が無いか空なら 204、文字列でなければ 111。セッションは検証しない。
- `/apps/:appId/*` は HTML を返す。ブラウザが直接開くため `X-Parse-*` ヘッダーを要求せず、App ID はパスで、権限はトークンで確かめる。App ID の不一致と、トークンの欠落、期限切れ、使用済み、種別違い、ユーザーの削除は、区別せず 410 とする。
- `POST /apps/:appId/request_password_reset` は、フォーム（`application/x-www-form-urlencoded`）で `token` と `new_password` を受け取る。`new_password` の欠落と短すぎるパスワードは 400。

一括実行 `POST /batch` は次のように処理する。

- 本文は `{ "requests": [{ "method", "path", "body"? }] }`。`method` は `GET` / `POST` / `PUT` / `DELETE`、`body` は JSON オブジェクトとする。
- 要素を先頭から 1 件ずつ、同じ API の通常のリクエストとして実行する。同じシートへの書き込みは直列化される（§5.3）ため、並列にはしない。途中で失敗しても残りを続け、実行済みの書き込みは取り消さない。
- 200 で、要素と同じ順の配列を返す。各要素は `{ "success": <通常の応答の本文> }` か `{ "error": { "code", "error" } }`。応答の本文が空なら `success` は `{}` とする。HTTP ステータスと `Location` は返さない。
- App ID、キー、セッションなどの `X-Parse-*` ヘッダーは、バッチのリクエストの値をすべての要素に使う。要素の `body` では §4.1 の `_ApplicationId` や `_method` の変換を行わないため、要素ごとに認証情報を変えることはできない。
- `GET` と `DELETE` の `body` は、§4.1 と同じ規則でクエリパラメータに移す。
- `/files` へのアップロードは、`body` の JSON をファイルの内容として保存する。Base64 と `_ContentType` による形式は変換しないため、画像などは単独のリクエストで送る。
- `path` は `/` で始め、ベースパスは付けても省いてもよい。`..` などを正規化した後のパスが `/classes`、`/users`、`/roles`、`/files` の配下でない要素は 107 とする。`/batch` の入れ子も 107。いずれもその要素だけの失敗とし、残りは実行する（Parse Server は全体を拒否する）。
- 次の場合は、1 件も実行せずに全体を拒否する。
  - 51 件以上: 107（Parse Server の件数超過と同じ `INVALID_JSON`）。マスターキー付きでも同じ。空の配列は `[]` を返す。
  - `transaction: true`: 119。シートへの複数の書き込みは、まとめて取り消せないため。
  - `requests` や要素の形式の誤り: §4.5 の入力検証と同じ 111 / 142。

Parse に無い SheetDB 独自の管理用エンドポイントは、Parse の将来のパスと衝突しないよう `/_sheetdb/` 以下に置く。

- `POST /_sheetdb/cache/invalidate`: キャッシュを破棄し、`{"invalidated": ["<シート名>", ...]}` を返す。シートを手作業で編集し、TTL を待たずに反映したいときに使う。
  - 本文は `{"className"?: string, "refresh"?: boolean}`。`className` を省略するか、本文を送らなければ、キャッシュ済みの全シートを対象にする。誤って全シートを対象にしないよう、未知の項目（HTTP 400）と JSON 以外の本文（HTTP 415）は 142 で拒否する。`Content-Type: application/json` を付けて本文を空にした場合も、不正な JSON として 142（HTTP 400）になる。
  - `className` には `_User` / `_Role` のほか、状態の応答に含まれるシート名（`_Users` など）も指定できる。使えない名前は 103。シートやキャッシュが無い場合はエラーにせず、`invalidated` に含めない。
  - 行を削除し、`cache_sheets` は「未取得」（`fetched_at` が 0、§5.3）に戻す。期限切れにするのとは異なり、次の読み取りは古い内容を返さずにシートからの取得を待つ。
  - `refresh` が true なら、応答後に対象のシートを 1 枚ずつ取得し直す。`className` で指定したシートは、キャッシュが無かった場合も取得する。失敗しても応答には影響せず、エラーの種類とシート名だけをログに出す（`cache_refresh_failed`、§10）。Workers は応答後の処理を約 30 秒で打ち切るため、間に合わなかったシートは次の読み取りで取得する。
  - 無効化の前に始まっていた取得は、行単位の更新と競合した場合（§5.3）と同じく期限切れとして保存し、次の読み取りで再取得する。判定のため `last_write_at` を無効化の 1 秒前まで進める。無効化の時刻としないのは、同じ秒に始まる取り直しまで期限切れにしないため。
  - 既知の制約: 無効化と同じ秒に始まっていた取得と、初めてのシートの取得は、期限内として保存されることがある。同時に処理中の読み取りは、対象が見つからない応答や内部エラー（1）になることがある。いずれも、もう一度実行すれば解消する。
- `GET /_sheetdb/cache/status`: `{"results": [{"sheetName", "fetchedAt", "expiresAt", "rowCount", "refreshing"}]}` をシート名の順に返す。期限切れのシートも含む。日時は ISO 8601 文字列、`rowCount` は最終行番号（§5.1 の `row_count`）、`refreshing` は再取得中か（開始から 2 分を過ぎたものは中断とみなし false）。

API ドキュメントは、ルートの定義（Hono OpenAPI）からリクエストのたびに生成する。

- `/openapi.json` には実装済みのルートだけを載せる。パスはベースパスを含まず、`servers` に設定 `public_url` を入れる。未設定なら、同じホストのベースパス（`/parse`）とする。`/health` の `servers` は `/` とする。
- 認証のヘッダー（`X-Parse-Application-Id`、`X-Parse-Session-Token`、`X-Parse-Master-Key`、`X-Parse-REST-API-Key`）はセキュリティスキームとして定義する。ルートの `security` には固有の要件（マスターキー必須、セッション必須）だけを書き、App ID と、`require_rest_api_key` が true の場合の REST API キーは生成時に加える。
- タグは、ルートに指定が無ければパスの先頭の要素から決める（`packages/server/src/openapi.ts`）。新しい種類のパスを追加したら、対応表にも加える。
- `/docs` は Scalar で表示する。画面のスクリプトは jsDelivr からバージョンを固定して読み込むため、閲覧にはインターネット接続が必要になる。画面で入力したキーを外部のサービスに送らないよう、テレメトリーと AI 機能は無効にし、プロキシも設定しない。
- 公開するのは API の仕様だけで、App ID やキー、スプレッドシートの内容は含めない。

`/classes/_User`、`/classes/_Role` へのアクセスは `/users`、`/roles` と同じ処理にルーティングする。

- `packages/server/src/parse-api.ts` で、ルートを選ぶ前にパスの `/classes/_User` と `/classes/_Role` を `/users` と `/roles` に読み替える。リダイレクトはしない。入力の検証、権限、応答、エラーは、すべて読み替えた先と同じになる。
- `POST` の `Location` も、`<ベースパス>/users/<objectId>` と `<ベースパス>/roles/<objectId>` になる。`GET /classes/_User/me` は `/users/me` と同じ応答を返す。
- `/users` と `/roles` の作成・更新でも、`objectId`、`createdAt`、`updatedAt`、`ACL` に原子操作（`__op`）を指定すると 105 とする（§4.4）。

`/schemas` は、シートの 1 行目と 2 行目から Parse 形式のスキーマを作る。すべてマスターキー必須で、無ければシートを読まずに 403（119）とする。

```json
{
  "className": "GameScore",
  "fields": {
    "objectId": {"type": "String"},
    "createdAt": {"type": "Date"},
    "updatedAt": {"type": "Date"},
    "ACL": {"type": "ACL"},
    "score": {"type": "Number", "required": true, "defaultValue": 0}
  }
}
```

- `GET /schemas` は `{"results": [...]}` をシートの並び順で、`GET /schemas/:className` は 1 件をそのまま返す。
- **対象**: `_Users`（`_User` として）、`_Groups`（`_Role` として）と、§2.1 のシート名の制約を満たすシート。`_Files` などその他の `_` 始まりのシート、クラス名に使えない名前のシート、グラフだけのシートは一覧に含めない。
- **フィールド**: `objectId`、`createdAt`、`updatedAt`、`ACL` は、シートの内容にかかわらず常に上の型で返す。ACL の 9 カラムや `_password_hash` など、`_` 始まりのカラムは返さない。`_Role` の `groups` カラムは、`/roles` と同じく `roles` として返す。
- **型**: §2.1.1 の `type` を `String` / `Number` / `Boolean` / `Date` / `Array` / `Object` / `Pointer` / `File` / `GeoPoint` にする。メタデータに型の無いカラムでは `type` を省略する。参照先クラスはメタデータに無いため、`Pointer` に `targetClass` は付けない。
- **制約**: `required` は true のときだけ、`defaultValue` は `null` 以外の `default` があるときだけ付ける。`unique`、`min`、`max`、`format` は Parse のスキーマに無いため返さない。`classLevelPermissions` も、権限を行単位の ACL だけで管理するため返さない。
- **読み取り**: 2 行目は D1 にキャッシュしていないため、常にシートを読む。シート数によらず、一覧の取得とまとめ読み（`values:batchGet`、40 シートごとに 1 回）だけで済ませる。
- **エラー**: 使えないクラス名は 103、シートの無いクラスは 101（404）。カラム名の重複やメタデータの不備は、シート名とカラム名を示して 142 とする。一覧では 1 シートでも不備があれば全体を 142 とし、部分的な結果は返さない。
- **変更**: `/schemas/:className` への `POST` / `PUT` / `DELETE` は未対応で、119 とする。

次のパスは、対応していない Parse の機能のもの。404 ではなく明示的に 119（OperationForbidden）相当の未対応エラーを返す。Parse JavaScript SDK 8.7.2 が呼ぶパスは、すべて上の表のエンドポイントかこの一覧のどちらかに当たる。

| パス | 機能 |
|---|---|
| `/functions/*`、`/jobs/*`、`/cloud_code/*`、`/hooks/*` | Cloud Code |
| `/push`、`/classes/_PushStatus/*` | Push 通知 |
| `/installations/*`、`/classes/_Installation/*` | Installation。SDK は後者を呼ぶ |
| `/classes/_Session/*` | セッションの一覧と操作（現在のセッションは `/sessions/me`） |
| `/classes/_JobStatus/*` | ジョブの状態 |
| `/aggregate/*` | 集計。SDK の `query.aggregate()` と `query.distinct()` |
| `/config`、`/events/*` | `Parse.Config`、`Parse.Analytics` |
| `/purge/*` | クラスの全オブジェクトの削除（`Parse.Schema` の `purge()`） |
| `/loginAs`、`/verifyPassword`、`/upgradeToRevocableSession` | 別のユーザーとしてのログイン、パスワードの照合、旧形式のセッションの移行 |

- `/*` は、その上のパス（`/installations` など）と下位のパスをすべて含む。メソッドは問わず、マスターキー付きでも同じ応答とする。
- HTTP ステータスは 400、メッセージは `<機能名> is not supported by SheetDB` とする。機能名は固定で、リクエストの内容は含めない。
- `/openapi.json` には、例外として代表的な操作だけを `Unsupported` タグで載せる。載せていないメソッドと、`/*` の下位のパスも、実際には同じエラーで拒否する。
- §4.1 のヘッダーの検証を先に行う。App ID やマスターキーが一致しなければ 403。

### 4.3 クエリ

- `where` は D1 の `cache_rows.data` に対して `json_extract` を用いた SQL に変換する。
- 対応演算子: `$lt $lte $gt $gte $ne $in $nin $exists $regex $all $or $and $nor $select $dontSelect $inQuery $notInQuery`（`$select` 系はサブクエリを先に実行し、`$select` / `$inQuery` を `$in`、`$dontSelect` / `$notInQuery` を `$nin` に展開）。
- 位置情報: `$nearSphere`（`$maxDistance` / `$maxDistanceInRadians` / `$maxDistanceInMiles` / `$maxDistanceInKilometers`）、`$within.$box`、`$geoWithin.$polygon` / `$geoWithin.$centerSphere`。D1 には地理関数が無いため、`$box` は `data` 内の緯度・経度を `json_extract` で取り出す SQL の範囲条件で、それ以外は SQL で候補を絞った後に Worker 内で判定・並べ替えを行う。
- `order`、`limit`（既定 100、上限は設定 `query_limit_max`）、`skip`、`keys`、`excludeKeys`、`count`、`include`（Pointer の展開。キャッシュ内で解決）。
- 対応しない演算子は 102（InvalidQuery）を返す。一覧とメッセージは `UNSUPPORTED_WHERE_OPERATORS` に置く。
  - `$relatedTo`（`Relation` 型）、`$text`（全文検索）: 今後の拡張候補（§11）。
  - `$containedBy`: 対応しない。
  - `$geoIntersects`: `Polygon` 型のカラムが無いため対応しない。
  - `$eq`: 対応しない。値を直接指定する。
- ACL フィルタは SQL の WHERE に組み込む（`public_read = 1 OR users_read に自分 OR groups_read に所属グループ`）。条件は `packages/server/src/acl/sql.ts` の `aclReadFilterSql()` が作る。
  - マスターキーでは条件を付けない。匿名では `public_read = 1` だけにする。
  - 配列のカラムは `json_each` で展開して比べる。NULL、壊れた JSON、配列以外の値、文字列でない要素は権限なしとし、クエリ全体をエラーにしない。
  - バインド変数は、ユーザーの objectId と、所属グループ名をまとめた JSON 配列の最大 2 個とする。
  - 更新・削除用の `aclWriteFilterSql()` もあるが、キャッシュは古いことがあるため、事前の確認にだけ使う。

`where` の変換は `packages/server/src/query/where.ts` に集約し、次の取り決めに従う。

- **フィールド**: `objectId` / `createdAt` / `updatedAt` は `cache_rows` の専用列、それ以外は `data` の JSON パスに対応させる。`a.b` はオブジェクトの中を指す（配列の添字や、配列の要素の中は指せない）。`_` 始まりの名前は、マスターキーの有無にかかわらず 102 とする。`_password_hash` を条件にすると、一致の有無から値を推測できるため。
- **SQL**: 値はすべてバインドする。JSON パスは、引用を壊す文字（`"`、`\`、制御文字）を拒否したうえで SQL に埋め込む。D1 のバインド変数は 1 文あたり 100 個までなので、`$in` / `$nin` の値は型の種類ごとに 1 つの JSON 配列にまとめ、個数にかかわらずバインド変数を 1 つしか使わない。その種類の値が 1 個だけなら、等価比較と同じく `= ?` で渡す（`Pointer` は常に JSON 配列）。
- **条件の数**: 演算子と論理演算子（とその分岐）を合わせて 50 個、バインドする値は 80 個までとし、超えたら 102 とする。D1 の式の深さ（100）とバインド変数の上限に、ACL などの条件を加えても収めるため。
- **比較できる値**: 文字列・数値・真偽値・`null`・`Date`・`Pointer`。配列・オブジェクト・`File`・`GeoPoint` との等価比較は 102 とする。`$lt` などの大小比較は文字列・数値・`Date` だけを受け付ける。`File` は `{"photo.name": "<ハッシュ名>"}` のように `name` を指すか、`$exists` で絞り込む。
- **型**: 型が違う値は一致しない（`1` と `"1"`、`1` と `true`）。大小比較も同じ型の値だけを対象にする。文字列は大文字小文字を区別し、コードポイント順で比べる。`createdAt` / `updatedAt` には `Date` と ISO 8601 文字列のどちらも使える。
- **配列のフィールド**: 要素のどれかが条件を満たせば一致とする。`$ne` / `$nin` はどの要素も一致しないこと、`$all` は指定した値をすべて含むことを表す。空の `$in` / `$all` は何にも一致しない。
- **値なし**: 値の無いフィールドは `null` と等しい。そのため `$ne` / `$nin` は（`null` を指定したときを除き）値の無い行にも一致する。`$exists` はキーの有無で判定する。
- **`$within.$box`**: `[南西, 北東]` の 2 つの `GeoPoint` を指定し、境界を含む。`GeoPoint` でない値には一致しない。緯度 ±90、経度 ±180 を外れた値や、専用の列への指定は 102 とする。日付変更線はまたがない。南西の緯度・経度が北東より大きい範囲は、エラーにせず何にも一致しない。またぐ範囲は、経度 180 度で 2 つに分けて `$or` で指定する。
- **`$nearSphere`**: 中心の `GeoPoint` からの距離で絞り込み、近い順に並べる。距離は、地球を球とみなしてハバーサイン公式で求める。半径は 6371 km、3958.8 マイルとする。`GeoPoint` の無い行には一致しない。
  - 上限の単位は、`$maxDistance` と `$maxDistanceInRadians` がラジアン（中心角）、`$maxDistanceInMiles` がマイル、`$maxDistanceInKilometers` がキロメートル。境界を含む。負の値、2 つ以上の同時指定、`$nearSphere` の無い指定は 102 とする。
  - 上限を省略すると、距離では絞り込まない。返す件数は他のクエリと同じく `limit`（既定 100）で決まる。
  - `order` を同時に指定すると、距離順ではなく `order` の順に並べる（Parse のガイドに準拠）。距離による絞り込みは、どちらでも行う。同じ距離の行は行番号順とする。配列のフィールドは、最も近い要素の距離で並べる。
  - 並び順を 1 つに決めるため、`where` 全体で 1 回だけ使える。`$and` の中には書けるが、`$or` / `$nor` の中では 102 とする。並べ替えの要らない絞り込みには `$geoWithin.$centerSphere` を使う。
- **`$geoWithin.$centerSphere`**: `[中心, 半径（ラジアン）]`。境界を含む。並び順は変えない。
- **`$geoWithin.$polygon`**: 3 つ以上の頂点の配列。辺と頂点を含む。始点を最後に繰り返しても、繰り返さなくてもよい。経度を x、緯度を y とする平面上の図形として判定するため、`$box` と同じく日付変更線をまたがない。またぐ範囲は 2 つに分けて `$or` で指定する。`Polygon` 型の値（`{"__type":"Polygon"}`）での指定は 102 とする。
- **`$geoWithin` の座標**: `GeoPoint` のほか、SDK が送る `[経度, 緯度]` の配列も受け付ける。
- **位置情報の候補の絞り込み**: 円と多角形は、SQL では図形を囲む緯度・経度の範囲で絞り、Worker が `$regex` と同じ `postFilter` で判定する。円の範囲が日付変更線をまたぐときは経度を 2 つに分け、極を含むときは経度で絞らない。計算誤差で縁の点を取りこぼさないよう、範囲は約 1 m 広げる。`$nor` の中では、範囲による近似が一致する行を落とすため、SQL では絞らない。
- **`$regex`**: D1 には正規表現の関数が無いため、SQL では一致しうる行に絞るだけにし、Worker が `where` 全体を JavaScript で評価し直す（`postFilter`）。`$or` / `$nor` の中でも使える。`postFilter` があるときは、`skip` / `limit` / `count` を SQL ではなく評価の後に適用する。構文は JavaScript の RegExp に従い、`$options` は `i` / `m` / `x` / `s` に対応する。SDK の `startsWith` などが使う `\Q…\E` も解釈する。処理時間の長い正規表現は個別に検出せず、Workers の CPU 時間の上限に任せる。
- **エラー**: 不正な形式と未対応の演算子は 102 とする。知らない `$` 始まりのキーも、論理演算子や比較する値の中を含め、どの深さにあっても無視せずに 102 とし、メッセージでそのキーを示す。メッセージにはフィールド名と演算子名だけを含め、値は含めない。

サブクエリの展開は `packages/server/src/query/subqueries.ts` の `rewriteSubqueries()` に集約し、結果を `compileWhere()` に渡す。次の取り決めに従う。

- **形式**: `$inQuery` / `$notInQuery` は `{ className, where }`、`$select` / `$dontSelect` は `{ query: { className, where }, key }`。後者の `where` は省略でき、全行を対象にする。`limit` や `order` などほかのキーは、Parse Server と同じく無視する。`objectId` などの専用の列に `$inQuery` / `$notInQuery` は使えない（102）。
- **権限**: サブクエリにも、呼び出し元の読み取り ACL を適用する。読めない行は結果に含めない。`_Users` を対象にするとき、マスターキー以外では、`authData` と `email` を `where` と `key` に使うと 102 とする。どちらも本人とマスターキー以外への応答に含めない（§4.2）ので、一致の有無から値を推測できないようにするため。
- **存在しないクラス**: 空の結果として扱う。`$in` は何にも一致せず、`$nin` はすべてに一致する。使えないクラス名は 103 とする。
- **`$select` の値**: 重複を除く。`key` は `a.b` の形でオブジェクトの中も指せる。値の無い行、`null`、比較できない値（配列、オブジェクト、`File`、`GeoPoint` と、比べる専用の列に合わない型）は候補から除く。`null` を含めると、`$dontSelect` が値の無い行をすべて除いてしまうため。`createdAt` / `updatedAt` は `Date` として比べる。
- **併用**: 同じフィールドに `$in` と `$inQuery` / `$select` を書くと、Parse Server と同じく候補を 1 つの一覧にまとめる（どれかに一致すればよい）。両方を満たす条件は `$and` で書く。`$nin` 側も同様にまとめる。
- **上限**: 入れ子は 2 段（サブクエリの中のサブクエリ）まで、数は入れ子も含めて 1 クエリに 10 個まで、サブクエリに一致する行は `query_limit_max` までとし、超えたら 102 とする。一致する行を切り詰めると `$notInQuery` などが誤った行を返すため、切り詰めずにエラーにする。候補は 1 つの JSON 配列でバインドするので、D1 のバインド変数の上限には影響しない。

`where` 以外のクエリパラメータの解析は `packages/server/src/query/params.ts`、検索の実行は `packages/server/src/query/execute.ts` に集約し、次の取り決めに従う。

- **`order`**: カンマ区切りで 10 個まで。`-` を付けると降順になる。フィールド名の規則は `where` と同じで、`_` 始まりは並び順から値を推測できるため 102 とする。`$` 始まり（`$score` など）も 102 とする。`Date` は日時の順に並べる。型が混在するときは、値なし、数値と真偽値（`false` は 0、`true` は 1）、文字列の順とする。値の無いフィールドと `null` は区別せず、昇順では先頭、降順では末尾に置く。同順の行は、昇順・降順のどちらでも行番号順とする。
- **`limit`**: 省略時は 100。`query_limit_max` を超える値は、Parse Server と同じくエラーにせず上限に切り詰める。上限が 100 より小さければ、省略時も上限に従う。`0` なら `results` を空の配列にする（Parse 準拠）。`count=1` と組み合わせると、件数だけを取得できる。
- **`skip`**: 省略時は 0。
- **`count`**: `1` か `true` なら、`skip` / `limit` を適用する前の件数を `count` として返す。`0` か `false` なら省略と同じ。行と件数は 1 つの D1 バッチで読み、食い違わないようにする。
- **`keys` / `excludeKeys` / `include`**: カンマ区切りの名前の一覧。空文字列は省略と同じ。フィールドの選択は応答の変換（§4.2）で行う。
- **エラー**: `limit` / `skip` が 0 以上の整数でない、`where` が JSON でないなど、不正な値は 102 とする。`distinct` は未対応のため 102 とする（SDK の `query.distinct()` が呼ぶ `/aggregate/*` は 119、§4.2）。それ以外の知らないパラメータは無視する。

`include` による Pointer の展開は `packages/server/src/query/include.ts` に集約し、次の取り決めに従う。

- **パス**: `author.company` のように、展開した先の Pointer もドット区切りで指定できる。`author.company` は `author` の指定を兼ねる。1 つのパスは 3 段までとし、超えたものと、空の名前を含むもの（`a..b`）は 102 とする。Parse Server の既定には段数の上限が無いが、1 リクエストで読むシートと行の数を抑えるために設ける。
- **対象**: Pointer と、配列の要素の Pointer を展開する。存在しないフィールドと Pointer 以外の値は、エラーにせずそのまま返す。オブジェクトの中の Pointer と、すべてを展開する `*` には対応しない。
- **展開後の形**: 参照先の応答（§4.2）に `"__type": "Object"` と `className` を加える。`className` は Pointer の値（`_User` など）をそのまま使う。
- **権限**: 参照先の行ごとに読み取り権限を評価する。読み取れない行、存在しない行やシート、使えないクラス名への参照、後述の上限を超えた参照は、区別せずに Pointer のまま返す。`_Users` の行には §4.2 の規則を適用する。
- **読み取り**: 1 段ごとに参照先をクラス別にまとめ、キャッシュを用意（§5.2）してから、1 文あたり 90 件までの `objectId` で検索する。キャッシュを用意できなければ（Sheets API の障害など）、リクエスト全体をエラーにする。読むシートは、すべての段を合わせて 1 リクエストあたり 10 種類までとし、参照が現れた順に数える。存在しないシートはキャッシュされず、参照のたびに Sheets API を呼ぶため、行の内容によってクォータ（§5.4）を使い切られないようにする。
- **応答の大きさ**: 1 リクエストで展開して加える参照先は、JSON にした文字数の合計で 1,000 万文字までとする。同じ参照先も展開するたびに数え、浅い段から順に、残りに収まるものだけを展開する。参照先を読む前に行の大きさを調べ、残りに収まらない行は読まない。残りの行も、合計が残りに収まる分ずつ読む。読む前の判定には応答から除くフィールド（`authData` など）の大きさも含み、同じ段の参照先は重複を除いて先に読むため、上限の近くでは、応答に収まる参照も Pointer のまま残ることがある。Pointer の配列を重ねると、少ない行からでも応答が Workers のメモリの上限（128 MB）を超えうるため。
- **`keys` / `excludeKeys`**: 展開の前に、最上位のオブジェクトだけに適用する。`keys` に含まれない Pointer は展開しない。展開したオブジェクトのフィールドは絞り込まない。

### 4.4 原子操作

`Increment`、`Add`、`AddUnique`、`Remove`、`Delete` に対応。Durable Object 内で「最新行を読む → 演算 → 書き戻す」を直列に行う。`AddRelation` / `RemoveRelation` は未対応。演算は `packages/server/src/do/operations.ts` に集約する。

| 操作 | 値がある場合 | 値が無い場合（作成時、空セル、無いカラム） |
|---|---|---|
| `{"__op":"Increment","amount":数値}` | `amount` を足す。数値でなければ 111 | `amount` |
| `{"__op":"Add","objects":[…]}` | すべて末尾に加える。配列でなければ 111 | `objects` |
| `{"__op":"AddUnique","objects":[…]}` | 等しい要素が無いものだけを末尾に加える。配列でなければ 111 | 重複を除いた `objects` |
| `{"__op":"Remove","objects":[…]}` | 等しい要素をすべて除く。配列でなければ 111 | `[]` |
| `{"__op":"Delete"}` | セルを空にする | 何もしない（無いカラムは追加しない） |

- **検証**: 適用後の値を、通常の値と同じくメタデータで検証する。`string` のカラムへの `Increment` や、配列でないカラムへの配列の操作は、値が無くても 111。`min` / `max` / `unique` の違反と、`required` のカラムの `Delete` は 142。1 つでも誤りがあれば、他のフィールドも書かない。
- **作成時**: `Increment` は `default` に足さず、`amount` を値とする。`Delete` は値の指定が無いものとして扱い、`default` があれば適用する。
- **数値の精度**: `amount` は小数や負数でもよい。計算は IEEE 754 の倍精度で行い、丸めない（`0.1` に `0.2` を足すと `0.30000000000000004`）。整数が正確なのは ±(2^53 − 1) まで。金額などは最小単位の整数で持つ。結果が有限の数値でなければ、`type` の有無や `min` / `max` にかかわらず 111。
- **要素の比較**: 保存形式に揃えた JSON の値で比べる。オブジェクトはキーの順序を無視し、配列は順序も比べる。`1` と `"1"` は区別する。`Pointer` は `className` と `objectId`、`Date` は UTC の日時で比べる。`AddUnique` は、既にある要素同士の重複は除かない。
- **復号できないセル**: `Delete` は受け付け、ほかの操作は 111 とする。
- **形式の誤り**: `amount` や `objects` の欠落と型の誤り、文字列でない `__op` は 111。
- **入れ子**: 操作を指定できるのは最上位のフィールドだけとする。オブジェクトや配列の中、`objects` の要素に `__op` キーがあれば、データとして保存せずに 111 とする。値を使わずに無視する `createdAt` と `updatedAt` の中は調べない。
- **予約フィールド**: `objectId`、`createdAt`、`updatedAt`、`ACL`、`_` 始まりのキーへの操作は 105。
- **未対応の操作**: `AddRelation`、`RemoveRelation`、`Batch` などは 119（§4.5）。
- 応答に含める値は §4.2 を参照。

### 4.5 エラーコード（抜粋）

| code | 意味 |
|---|---|
| 1 | 内部エラー |
| 101 | オブジェクトが存在しない / ログイン失敗 |
| 102 | 不正なクエリ |
| 103 | 不正なクラス名（`_` 始まりなど） |
| 105 | 不正なキー名 |
| 107 | バッチの件数超過、バッチの要素のパスが不正（§4.2）、`/scriptlog` のクエリが不正（§10.5） |
| 111 / 142 | 型不一致 / メタデータによる検証エラー |
| 119 | 権限なし / 未対応操作 |
| 125 | メールアドレスの形式が不正 |
| 129 / 130 | ファイルが上限サイズを超過 / ファイルの保存に失敗 |
| 141 | 設定によりシート作成が禁止されている |
| 153 | 削除するファイルが無い / ファイルの削除に失敗 |
| 200 / 201 | username / password 未指定 |
| 204 / 205 | email 未指定 / email に該当するユーザーなし |
| 202 / 203 | username / email 重複 |
| 206 / 209 | セッション未指定 / 無効 |
| 155 | リクエスト数の上限超過（§4.6） |
| 252 | 未対応の認証方式（§6.2） |

#### HTTP ステータス

Parse Server と同じく、次の対応を既定とする。クライアントは HTTP ステータスではなく `code` で判別する。

| code | HTTP |
|---|---|
| 1 | 500 |
| 101 | 404 |
| 155 | 429 |
| その他 | 400 |

コードを変えずに HTTP ステータスだけを変える例外は次のとおり。

- `X-Parse-Application-Id` の不一致など、認証前の拒否: 119 を 403 で返す（§4.1）。
- マスターキー必須の操作にマスターキーが無い場合: 119 を 403 で返す（§6.4）。
- 未定義のルート: 119 を 404 で返す。
- ファイルの上限サイズの超過: 129 を 413 で返す（§4.2）。

#### 例外の変換

- 入力検証（Zod）の失敗は、型の不一致（必須項目の欠落を含む）を 111、それ以外を 142 とする（`/scriptlog` のクエリは、どちらも 107）。複数ある場合は、先頭のエラーのコードを使い、メッセージは連結する。メタデータによる検証エラーも同様にまとめる。
- JSON として解釈できない本文など、リクエスト形式の誤りは 142 とする。
- 設定、Google 認証、Sheets API の失敗と想定外の例外は、すべてコード 1 の固定メッセージにする。原因はサーバーのログにのみ残し、秘匿情報を含みうる例外は例外名だけを記録する（§10.3）。

### 4.6 レート制限

Cloudflare Workers の Rate Limiting バインディング（`RATE_LIMITER`）で、クライアントごとのリクエスト数を制限する。D1 や Durable Object にはカウンターを持たない。

- 上限は 60 秒あたり 600 リクエスト。`wrangler.toml` の `[[ratelimits]]` に静的に書き、変更にはデプロイが必要になる。`namespace_id` は Cloudflare アカウント内で一意な整数とし、同じ値を使う Worker とはカウンターを共有する。リポジトリの値は仮のもので、`sheetdb init` が Worker 名から決めた値に書き換える（§8.1.3）。`init` を使わずにデプロイする場合は手で変える。
- `period` はバインディングから読み取れないため、`Retry-After` に使う秒数はコードの定数（`RATE_LIMIT_PERIOD_SECONDS`）に持つ。`period` を変えるときは両方を変更する。
- 制限の単位（キー）は、有効なセッションがあれば `s:<セッショントークン>`、それ以外は `ip:<CF-Connecting-IP>`。トークンが無い、無効、期限切れのリクエストはすべて IP アドレスで数える。未検証のトークンをキーにすると、値を毎回変えるだけで `/login` の総当たりなどの制限を避けられるため。本文の `_SessionToken` も同じ扱いとする（§4.1）。
- セッションの検証は D1 の `sessions` を 1 回読む。有効な結果は `c.var.session` に保持し、ルートでの検証では読み直さない。無効なトークンはここでは拒否せず、セッションを使うルートが従来どおり 209 を返す。
- `CF-Connecting-IP` が無い環境（ローカルなど）では、IP アドレスで数えるリクエスト全体で 1 つのキーを共有する。
- マスターキーのリクエストは対象外とする。
- 適用範囲は、Parse 共通ミドルウェア（§4.1）を通過したすべてのリクエストと、ベースパス外のセットアップ画面（`/setup` と `/setup/*`。Google OAuth のコールバックを含む）。未定義のルートも含む。セットアップ画面はトークンの有効性によらず IP アドレスで数え、カウンターを API と共有し、超過時は 429 の HTML を返す。`/_sheetdb/setup/*` はマスターキー必須なので、正しいマスターキーが付いていれば数えない。App ID やキーの検証で拒否したリクエスト、CORS のプリフライト、ベースパス外の `/health`・`/docs`・`/openapi.json`、メールのリンク先（`/apps/:appId/*`）は数えない。
- バッチ（`/batch`）は、本体と各要素をそれぞれ 1 リクエストとして、バッチの送信元と同じキーで数える。途中で上限に達したら、残りの要素の結果が 155 のエラーになる。
- 上限を超えたら、ルートを実行せずに HTTP 429、`{"code":155,"error":"Too many requests"}` と `Retry-After: 60` を返す。ブラウザーから読めるよう、CORS で `Retry-After` を公開する。OpenAPI の 429 は、文書の生成時（`packages/server/src/openapi.ts`）に対象の全ルートへ足すため、ルートごとには書かない。
- 設定 `rate_limit_enabled`（既定 true）を false にすると、デプロイせずに無効化できる。バインディングが無い環境（テストなど）でも何もしない。

制約:

- カウンターは Cloudflare の拠点ごとに独立し、結果整合で更新される。厳密な上限ではなく、過剰な利用を抑えるための目安とする。
- IP アドレスで数えるリクエストは、同じ IP アドレスを共有するクライアント（NAT やモバイル回線など）で上限も共有する。
- IP アドレスを変えながら送る分散した攻撃は防げない。対策が必要なら、Cloudflare の WAF（Rate Limiting Rules）を併用する。

## 5. キャッシュ

### 5.1 D1 テーブル

D1 の INTEGER の時刻カラムは Unix 秒とする。例外は 2 つで、`cache_rows` の `created_at` / `updated_at` はシートの値と同じ ISO 8601 文字列（TEXT）、`logs` の `ts`（§10.5）は Unix ミリ秒で持つ。

```sql
CREATE TABLE cache_sheets (
  sheet_name        TEXT PRIMARY KEY,
  columns           TEXT NOT NULL,          -- ヘッダー行の JSON 配列
  row_count         INTEGER NOT NULL,       -- 最終行番号（空欄行含む）
  fetched_at        INTEGER NOT NULL,       -- 0 は未取得（§5.3）
  expires_at        INTEGER NOT NULL,
  refresh_started_at INTEGER,               -- 二重更新防止
  last_write_at     INTEGER                 -- 行単位の更新を最後に反映した時刻（§5.3）
);

CREATE TABLE cache_rows (
  sheet_name    TEXT NOT NULL,
  object_id     TEXT NOT NULL,
  row_number    INTEGER NOT NULL,
  data          TEXT NOT NULL,              -- ACL 以外のフィールドの JSON
  public_read   INTEGER NOT NULL DEFAULT 0,
  public_update INTEGER NOT NULL DEFAULT 0,
  public_delete INTEGER NOT NULL DEFAULT 0,
  users_read    TEXT NOT NULL DEFAULT '[]',
  users_update  TEXT NOT NULL DEFAULT '[]',
  users_delete  TEXT NOT NULL DEFAULT '[]',
  groups_read   TEXT NOT NULL DEFAULT '[]',
  groups_update TEXT NOT NULL DEFAULT '[]',
  groups_delete TEXT NOT NULL DEFAULT '[]',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (sheet_name, object_id)
);
CREATE INDEX cache_rows_sheet_row ON cache_rows (sheet_name, row_number);
CREATE INDEX cache_rows_sheet_updated ON cache_rows (sheet_name, updated_at);
```

- `columns` は列番号と添字が一致する配列とし、カラム名が空の列は空文字で持つ。
- `row_count` は途中の空欄行と識別できない行（§2.1）を含み、データが無ければ 2 とする。Sheets API は末尾の空欄行を返さないため、末尾の行を削除した後に全体を読み直すと `row_count` は小さくなり、その行番号は次の作成で再利用される。

シート全体の取り込みは `packages/server/src/cache/ingest.ts` に集約し、次の取り決めに従う。

- **置き換え**: 既存行の削除、全行の挿入、`cache_sheets` の更新を 1 つの D1 バッチ（トランザクション）で行う。途中で失敗すれば以前の内容がそのまま残る。成功すると `refresh_started_at` は NULL に戻る。
- **挿入の分割**: D1 のバインド変数は 1 文あたり 100 個までで、バッチ内でも文ごとに適用される。`cache_rows` は 15 列なので、6 行ずつの INSERT に分ける。1 回のバッチは文の数にかかわらず 1 クエリと数えられるため、呼び出し回数の上限には影響しない。
- **`data`**: `objectId` と ACL 9 列を除く、値のあるカラムを持つ。`createdAt` / `updatedAt` は専用列と同じ値を `data` にも入れる。`_Users` の `_password_hash` など `_` 始まりのカラムも含むため、応答を組み立てる側で取り除く。
- **日時が無い行**: 手作業で追加された行などで `createdAt` / `updatedAt` が空、または変換できない場合は、取得時刻で補う。シートには書き戻さないため、再取得のたびに値が変わる。
- **ACL が無い行**: 空、または変換できない ACL セルは権限なし（0 / `[]`）とする。`default_acl` は適用しない。
- **`fetched_at`**: シートの読み込みを始めた時刻とする。`expires_at` はこれに TTL を加えた時刻とする。
- **書き込みとの競合**: 読み込みを始めた後に行単位の更新が反映されていれば、置き換えを見送る（§5.3）。
- **エラー**: D1 の失敗は `CacheStoreError` に置き換え、シートの内容を含めない。

位置情報のための列や索引は持たない。カラム名はシートごとに自由に決まるため、全シート共通の `cache_rows` に緯度・経度の仮想列や式の索引をあらかじめ定義できない。位置情報の条件（§4.3）は、主キーなどで対象のシートに絞った全行を走査して評価する。スプレッドシートに収まる行数であれば許容できる。

行単位で保持することで、クエリを SQL で実行でき、書き込み時に該当行だけ差し替えられる。

### 5.2 読み取りフロー（stale-while-revalidate）

1. `cache_sheets` を引く。
2. 無ければ同期で Sheets API から全行を取得し、`cache_rows` を置き換えてから応答する。
3. あれば `cache_rows` から応答する。`expires_at` を過ぎていれば `ctx.waitUntil` で再取得をバックグラウンド実行する（`refresh_started_at` で多重実行を抑止）。
4. 任意で Cron Trigger（例: 5 分おき）が期限間近のシートを先回りで更新し、リクエスト時の再取得を減らす（後述）。

TTL は設定 `cache_ttl_seconds`（既定 1800、範囲は §8.3）。取り込みのたびに読み出すため、変更は次の取り込みから反映され、保存済みの `expires_at` は変わらない。すぐに反映するにはキャッシュを無効化する（§4.2）。

読み取りは `packages/server/src/cache/read.ts` に集約し、次の取り決めに従う。

- **期限の判定**: 現在時刻が `expires_at` 以上なら期限切れとする。
- **再取得の権利**: 応答する前に、条件付きの UPDATE で `refresh_started_at` に開始時刻を入れる。入れられた 1 つの要求だけが再取得する。判定に使った `fetched_at` から変わっていれば、他の要求の再取得が既に終わっているので開始しない。
- **再取得の失敗**: 期限切れの内容を残し、エラーの種類とシート名だけをログに出す（`cache_refresh_failed`、§10）。`refresh_started_at` を更新できない場合も含め、応答には影響しない。取得に失敗しても `refresh_started_at` は消さず、開始から 2 分たつまで次の再取得を始めない。失敗のたびに Sheets API を呼び直してクォータを消費しないためで、Worker が途中で終了した場合も同じ仕組みで回復する。
- **キャッシュが無いときの同時要求**: まとめずに、それぞれが取得する。置き換えはトランザクションなので内容は壊れない。取得の失敗は呼び出し元に伝える。
- **存在しないシート**: 読み込みが `invalid_request` で失敗したときだけ `getSpreadsheetMeta()` で有無を確かめる。無ければエラーにせず `undefined` を返し、応答はルートが決める（Parse と同じく、クエリは空の `results`、1 件取得は 101）。「無い」という結果はキャッシュしない。再取得でシートが無くなったと分かれば、そのキャッシュを削除する。
- **シート全体の読み取り**: カラム名と行を 1 つの D1 バッチで読み、再取得と重なっても食い違わないようにする。
- **行の並び**: 指定が無ければ行番号順とする。指定された並び順で同順になる行も行番号順とし、ページ分割の結果を安定させる。
- **メタデータ**: 2 行目の型・制約はキャッシュしない。必要な処理（書き込み）はシートから読む。
- **再取得の見送り**: 読み込み中の書き込みにより置き換えを見送ったとき（§5.3）は、失敗と違って `refresh_started_at` を消し、期限切れのまま次の読み取りで再取得する。

Cron Trigger による先回り更新は `packages/server/src/cache/prefetch.ts` と `packages/server/src/scheduled.ts` に実装し、次の取り決めに従う。

- **有効化**: 既定では無効。`packages/server/wrangler.toml` の `[triggers]` のコメントを外してデプロイすると有効になる。設定キー（§8.3）は設けず、Cron Trigger の有無だけで切り替える。無効に戻すときは `crons = []` としてデプロイする（項目を消すだけでは登録済みの Cron が残る）。
- **対象**: 取得済みのシートのうち、`expires_at` まで 300 秒以内のもの。期限切れも含む。期限の早い順に、1 回につき 10 枚まで再取得を始め、残りは次回に回す。Cron の間隔を 5 分より長くすると、対象になる前に期限が切れるシートが出る。
- **再取得**: 権利の取得、失敗時の扱い、シートが無くなったときの削除は、読み取り時の再取得と同じ処理を使う。リクエストや別の Cron が再取得中のシートは飛ばす。1 枚の失敗は他のシートに影響しない。
- **クォータ**: 読まれていないシートも、キャッシュがある限り更新し続ける。期限の 300 秒前から対象になるため、1 枚あたりの読み取りの間隔は、おおむね TTL から 300 秒を引いた時間を Cron の間隔の倍数に切り上げたものになる。5 分間隔の Cron なら、TTL 1800 秒で 25〜30 分に 1 回、TTL 600 秒で 5〜10 分に 1 回（TTL ごとに最大で約 2 回）。TTL が 300 秒以下なら、実行のたびに全シートが対象になる。
- **期限切れの行の削除**: 同じ Cron で、期限切れのセッション（§6.1）とメールトークン（§6.3）も一括削除する。Cron が無効でも期限切れのトークンは検証で拒否されるため、動作には影響しない。
- **古いログの削除**: 同じ Cron の `purge_logs` で、`logs`（§10.5）のうち設定 `log_retention_days`（§8.3）より古い行を、1 回につき 1000 行まで削除する。Cron が無効でも、ログの保存に合わせて同じ処理を行う（§10.5）。設定が不正な値なら、何も削除せずに失敗とする。
- **エラー**: 各処理は独立して行い、1 つが失敗しても残りを続ける。ログには処理名とエラーの種類だけを残す（`scheduled_job_failed`、§10）。

### 5.3 書き込みフロー

1. ACL を評価（更新・削除は対象行の最新キャッシュ、キャッシュが無ければ同期取得）。
2. Durable Object（スプレッドシート単位）へ処理を委譲し、同一シートへの書き込みを直列化する。
3. 作成: シートの最終行番号（空欄行を含む）+ 1 の行へ `values.update`（`append` は空欄行で表の検出が途切れるため使わない）。
4. 更新: 対象 `row_number` の該当セルのみ `values.batchUpdate`。新規カラムがあればヘッダー行を先に拡張。
5. 削除: 対象行の全セルを `values.clear`。`cache_rows` から該当行を削除。対象行が無い（削除済みを含む）場合は 101 を返す（要件 §12 #14）。更新も同じ。キャッシュにだけ残っていてシート自体が無い場合も 101 とする。
6. Sheets API 成功後、`cache_rows` の該当行を即時反映して応答する。全体の再取得はしない。

行の書き込みは `packages/server/src/do/` の `SheetWriter` に集約し、次の取り決めに従う。

- **呼び出し**: `getSheetWriter(env)` を使う。インスタンス名はスプレッドシート ID で、書き込み先もこの名前から決める（設定を読み直すと、変更の前後で別のインスタンスが同じシートに書きうるため）。RPC では例外の型とコードが失われるため、`SheetWriter` は失敗を値で返し、`getSheetWriter()` が `ParseError` に戻す。内部エラーの原因は Durable Object のログにだけ残す。呼び出し元の要求と対応付けられるよう、要求 ID とログレベルも RPC で渡す（§10.1）。
- **直列化の単位**: シート名（大文字小文字を区別しない）。別のシートへの書き込みは並行する。失敗した書き込みは後続を妨げない。
- **最新の内容の読み込み**: 書き込みごとにシート全体を 1 リクエストで読み、見出し・最終行・対象行・`unique`・原子操作のすべてに使う。見出しや列を個別に読むとリクエストが増えてクォータを圧迫し、キャッシュやメモリ上の行番号に頼ると、手作業での行の追加・並べ替えに気付かず他の行を上書きするため。行番号は保持しない。
- **処理の順序**: 原子操作の解決 → メタデータの検証と既定値 → セルへの変換 → `unique` の判定 → カラムの追加 → 行の書き込み。入力が不正なら何も書かない。`objectId`（既存と衝突すれば再生成）と日時もここで決める。作成では呼び出し側が `objectId` を指定することもでき、使用済みなら 142 とする（サインアップで、本人の ACL を行と同時に書くため）。
- **`unique`**: 値の無い行同士は重複とみなさない。オブジェクトはキーの順序を無視して比較する。違反は 142（`<カラム名> must be unique.`）とし、Parse の 137 は使わない。呼び出し側が `uniqueColumns` で指定したカラムは、メタデータに `unique` が無くても検査する（`_Groups.name` で使う）。
- **`required`**: 空文字は空セルになり、読み直すと値が無くなる。`required` のカラムに書く値が空セルになるなら 142 とする。
- **原子操作**: Parse の `{"__op": ...}` 形式のまま渡す。操作ごとの結果とエラーは §4.4 を参照。
- **カラムの追加**: 追加位置は §2.1 に従う。読み込みと書き込みを 1 回ずつで済ませるため、新しいフィールドと不足している予約カラムはまとめて追加する。
- **予約カラム**: 手作業で作られたシートに書き込む予約カラムが無ければ、`allow_add_column_via_api` にかかわらず追加する。
- **グリッドの拡張**: 作成が範囲外として拒否されたときだけ、グリッドの大きさを確認して 1000 行広げ、書き直す。セル数の上限などで 1000 行を足せなければ、必要な行だけを足す。
- **キャッシュの反映**: 同じシートの次の書き込みより前に、`afterWrite` で行う。反映に失敗しても、シートには書き込み済みなので成功として応答し、ログに残す（`cache_write_failed`、§10）。
- **シートの作成**: 作成の書き込みでシートの読み込みが拒否されたときだけ、シートの有無を確認し、無ければ作成してから行を書く。表記だけが違うシートがあれば、作成せずに 103 とする（§2.1）。書けない値が含まれていれば、シートも作らない。見出しもデータも無いシートは作成の途中で失敗したものとみなし、同じように見出しから作る。作成時のフィールドはカラムとして同時に追加し、`allow_add_column_via_api` は適用しない（§2.1）。
- ACL の評価は行わない。

キャッシュへの反映は `packages/server/src/cache/row.ts` に集約し、次の取り決めに従う。

- **呼び出し**: `SheetWriter` が `afterWrite` で `applyWriteToCache()` を呼ぶ。ルートから呼ぶ必要は無い。渡す値は、変更したカラムだけでなく書き込み後の行全体とする。
- **反映の内容**: 行の追加・差し替え・削除と、`cache_sheets` の更新（カラム名、最終行番号、`last_write_at`）を 1 つの D1 バッチで行う。行の変換はシート全体の取り込み（§5.1）と同じ。`fetched_at` と `expires_at` は変えないため、書き込みで期限は延びない。
- **未取得のシート**: 行は保存しない。一部の行だけを入れると、それが全行に見えるためで、次の読み取りがシート全体を取得する。ただし取得との競合を検出できるよう、`fetched_at` を 0 とした `cache_sheets` の行に `last_write_at` だけを記録する。`fetched_at` が 0 のシートは、読み取りでは未取得として扱う。
- **再取得との競合**: 書き込みより前に読み込みを始めた再取得は、書き込み前の内容を持つおそれがある。`last_write_at` が読み込みの開始時刻以降なら、置き換え全体を取り消して現在のキャッシュを残す。時刻は秒単位で前後を区別できないため、同じ秒の書き込みも競合とみなす。判定は置き換えと同じトランザクションで行う。
- **最初の取得との競合**: 残すキャッシュが無いため、読めた内容を期限切れとして保存して応答し、次の読み取りで再取得する。先に別の取得が保存していれば、そちらを残す。書き込みが続いても、取得を繰り返して応答が遅れることは無い。

### 5.4 Sheets API のクォータ

- 読み取りは TTL で、書き込みは 1 操作 1〜2 リクエストに抑える。
- 429 / 5xx は指数バックオフで最大 3 回再試行し、それでも失敗すれば 1（内部エラー）を返す。
- 再試行の間隔は 500ms、1 秒、2 秒を基準とし、最大 50% のジッターを加える。通信エラーと 30 秒のタイムアウト、クォータ超過を示す 403（`rateLimitExceeded` / `quotaExceeded` など）も同じ扱いとする。
- 401 はアクセストークンを破棄して 1 回だけ再試行する。この再試行は上記の 3 回に数えない。その他の 4xx は再試行しない。
- 応答を受け取れなかった要求は、Google 側で成功している場合がある。値の書き込みと消去は範囲を固定しているので、再試行しても結果は変わらない。シート追加は再試行が名前の重複（400）で失敗しうるため、呼び出し側がシートの有無を確認し直す。列・行の追加は余分な空の列・行が残りうるが、データには影響しない。
- グリッドの拡張は不足分の追加（`appendDimension`）だけで行う。大きさを直接指定すると、手作業で広げられた範囲を縮めてデータを失うおそれがある。
- エラー（`SheetsApiError`）に含めてよいのは HTTP ステータス、分類、Google のエラーコードだけとし、アクセストークン・URL・セルの値・応答本文は含めない。

### 5.5 Google アクセストークン

- リフレッシュトークンから取得し、期限の 60 秒前まで Worker の isolate 内メモリで再利用する。D1 には保存しない。
- リクエスト間で共有するのは取得済みのトークンだけとする。Workers では他のリクエストの I/O を待てないため、並行取得の集約は 1 リクエスト内に限る。
- `google_refresh_token` か Google クライアント情報が変わったら、キャッシュを破棄する。
- トークンエンドポイントの 429 / 5xx / 通信エラーは §5.4 と同じ方針で再試行する。`invalid_grant` は再試行せず、再認可が必要なエラー（`refresh_token_revoked`）として区別する。
- エラーに含めてよいのは Google の `error` コードだけとし、トークン・クライアントシークレット・応答本文は含めない。

## 6. 認証

### 6.1 ID / パスワード

- サインアップ: `username` 一意チェック（`_Users` キャッシュ）、PBKDF2-SHA256（反復 100,000 以上、ランダムソルト）でハッシュ化し `_Users` に行を追加。セッションを発行して返す（メールの確認が必要なユーザーを除く）。
- ログイン: `_Users` キャッシュから `username` または `email` で検索、ハッシュ照合。失敗時は 101。
- セッション: ランダム 32 バイトを `r:` プレフィックス付きで発行。D1 `sessions` に保存。有効期限は設定 `session_ttl_seconds`（既定 1 年）。

パスワードハッシュの形式:

- `<salt>` は 16 バイトの乱数、`<hash>` は 32 バイトの導出値。どちらもパディングありの標準 Base64 で表す。パスワードは正規化せず UTF-8 のバイト列にする。
- 生成時の反復回数は 100,000 回とする。要件の下限が 100,000 回で、Cloudflare Workers の PBKDF2 の上限も 100,000 回のため、それ以外は指定できない（ローカルの workerd は上限を強制しないので、超過はテストでは検出できない）。Workers の上限が上がれば、生成時の上限と既定値を引き上げる。
- 照合は 1,000〜1,000,000 回の保存値を受け付ける。上限は、壊れた保存値による過大な計算を防ぐためのもの。ランタイムの上限を超える値（現在の Workers では 100,000 回超）は、パスワードの不一致と区別できるよう、照合失敗ではなく例外（`PasswordHashError`、API では内部エラー）にする。照合に成功し、反復回数が既定値未満なら再ハッシュが必要と判定する。
- 形式が不正な保存値は、例外にせず照合失敗として扱う。
- 空のパスワードはハッシュ化しない（201）。

サインアップの手順:

- 設定の読み出し → 重複の確認 → パスワードのハッシュ化 → 行の書き込み → 確認メールの送信またはセッションの発行、の順に行う。設定の誤りやパスワードのハッシュ化の失敗で、行だけが残ることは無い。
- 重複は、大文字と小文字を区別した完全一致で判定する。`username` は 202、`email` は 203 とし、両方が重複していれば 202 を返す。
- キャッシュで見つからない重複（同時のサインアップ、キャッシュに未反映のシートの編集）は、書き込み時の `unique` の判定（§5.3 の 142）で検出し、同じ 202 / 203 に変換する。このとき両方が重複していれば、シートで左にあるカラムのコードを返す（既定の並びでは 202）。`_Users` の 2 行目から `unique` を外すと、この検出は働かない。
- `emailVerified` は、`verify_user_emails` が true で `email` があるときだけ FALSE にし、それ以外は空欄にする。
- `verify_user_emails` が true で `emailVerified` が FALSE のユーザーには、マスターキーで FALSE を指定した場合も含めて、セッションを発行しない（Parse Server の `preventLoginWithUnverifiedEmail: true` に準拠）。サインアップで得たセッションで、ログイン時の 205 を回避できないようにするため。確認後にログインしてセッションを得る。それ以外のユーザーには発行する。
- セッションの発行に失敗した場合は、作成済みの行を残して内部エラーにする。同じ内容で再送すると 202 になるが、ログインはできる。

ログインの照合:

- `username` と `email` は大文字と小文字を区別し、完全一致で検索する。両方が送られたら、両方に一致するユーザーだけを対象とする。どちらも無いか空なら 200、`password` が無いか空なら 201。
- シートの直接編集で値が重複していれば、行番号の小さい行を使う。
- ユーザーが存在しない、パスワードが違う、パスワードが未設定、保存値の形式が不正、のいずれも同じ 101（`Invalid username/password.`）とする。照合できるハッシュが無い場合もダミーのハッシュで同じ計算を行い、応答時間からユーザーの有無を推測しにくくする。
- 設定 `verify_user_emails` が true で `emailVerified` が FALSE なら、照合に成功しても 205（`User email is not verified.`）とし、セッションを発行しない。`email` を登録していないユーザーも、`emailVerified` が FALSE ならログインできない。セルが空欄なら拒否しない。
- セッションの発行後に行を読み直し、照合の間にパスワードの変更かユーザーの削除が済んでいれば、発行したセッションを取り消して 101 とする。変更時の失効処理より後に発行されたセッションが残らないようにするため。
- ログイン時の再ハッシュは行わない。

パスワードの変更（`PUT /users/:objectId`）:

- 再ハッシュして `_password_hash` だけに保存し、平文は保存も応答もしない。
- 書き込みに成功した後、そのユーザーのセッションを、変更に使ったものを除いて失効させる。マスターキーで変えた場合は全セッションを失効させる。発行済みのパスワードリセット用トークンも失効させる。

セッションの扱い:

- トークンは `r:` に、32 バイトの乱数をパディングなしの base64url（43 文字）で表した値を続けたもの（`^r:[A-Za-z0-9_-]{43}$`）。形式が違うトークンは D1 を参照せずに無効とする。
- 有効期限は発行時の `session_ttl_seconds` で決まり、後から設定を変えても発行済みのセッションには影響しない。検証しても延長しない。
- `expires_at` が現在時刻以前なら無効とする。期限切れの行は検証時に削除し、残りは一括削除（Cron 用）で消す。
- 失効は行の削除で行い、該当する行が無くてもエラーにしない。検証は毎回 D1 を参照する。
- トークンが送られてきて無効または期限切れなら 209、セッションが必須の操作でトークンが無ければ 206 を返す。検証は、セッションを使うルートだけが行う（古いトークンを持つクライアントもログインできるようにするため）。
- 有効なマスターキーを伴うリクエストではセッションを要求せず、トークンが送られてきても検証しない。例外は、トークンで対象を決める `/logout`、`/users/me`、`/sessions/me`（§4.2）。

```sql
CREATE TABLE sessions (
  token          TEXT PRIMARY KEY,
  user_object_id TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_object_id);
```

### 6.2 Auth0

- クライアントは Auth0 SDK でログインし、ID トークンを `authData.auth0 = { id: "<sub>", id_token: "<jwt>" }` として `POST /users` に送る。
- サーバーは Auth0 ドメインの JWKS で JWT を検証し、`sub` が一致する `_Users` 行があればログイン、無ければ作成（`username` は `auth0|...` などの `sub`、`email` はトークンから）。
- Auth0 は任意設定（`auth0_domain`、`auth0_client_id`）。未設定なら 252（UnsupportedService）を返す。

設定:

- `auth0_domain` はスキームやパスを含まないホスト名（例 `tenant.us.auth0.com`、カスタムドメインも可）、`auth0_client_id` はクライアントが使う Auth0 アプリケーションの Client ID とする。ID トークンの `aud` は Client ID なので、Auth0 の API（audience）の登録は不要。サーバーは Auth0 のコールバックを受けず、クライアントシークレットも使わない。
- どちらか一方でも未設定なら 252。`auth0` 以外のプロバイダーが `authData` に含まれていても、無視せずに 252 とする。
- 照合に使うのは `sub` だけで、発行元は保存しない。別のテナントに切り替えるときは、既存のユーザーの移行が必要になる。

トークンの検証（`packages/server/src/auth/auth0.ts`）:

- 署名は RS256 だけを受け付ける。`iss` は `https://<auth0_domain>/` と完全に一致し、`aud` に Client ID を含むこと。`azp` があれば Client ID と一致すること、`aud` が複数なら `azp` があることも必須とする。
- `exp` と `iat` は必須、`nbf` は任意とし、時計のずれを 60 秒まで許容する。`sub` は `authData.auth0.id` と一致すること。`nonce` はサーバーが発行していないため検証しない。
- 不正なトークンは、理由によらず同じ 101（`Auth0 auth is invalid for this user.`、HTTP 404）とする。
- JWKS（`https://<auth0_domain>/.well-known/jwks.json`）は isolate 内に 1 時間保持する。未知の `kid` のトークンが届いたら 1 回だけ取得し直す。ただし、でたらめな `kid` で通信を増やされないよう、前回の取得（失敗を含む）から 30 秒未満なら取得しない。取得中の Promise はリクエスト間で共有できないため、同時に届いたリクエストはそれぞれ取得することがある。この間隔は有効な鍵を保持している間だけ適用し、鍵が無いか期限切れなら、一時的な障害から早く復旧できるようリクエストごとに取得を試みる。リダイレクトには従わない。
- JWKS を取得できなければ、期限切れの鍵は使わず、内部エラー（コード 1、HTTP 500）にする。

ログインと作成（`packages/server/src/users/auth0.ts`）:

- 既存のユーザーでログインするときは、行を更新しない。リクエストの他のフィールドと、トークンの `email` の変更は反映しない。セッションの発行後にユーザーを探し直し、途中で削除されていれば、セッションを取り消して 101 とする。
- 作成するときの `email` は、トークンの `email_verified` が true で形式が正しい場合だけ保存し、`emailVerified` を TRUE にする。それ以外は両方とも空欄にする。マスターキー付きの `emailVerified` も使わない。確認メールは送らず、常にセッションを発行する。
- ログインで `emailVerified` は調べない（Parse Server 準拠。`verify_user_emails` による 205 は、パスワードでのログインだけに適用する）。
- `authData` には `{"auth0":{"id":"<sub>"}}` だけを保存し、ID トークンは保存しない。`_password_hash` は空欄にする。`ACL` とその他のフィールドは、サインアップ（§4.2）と同じく扱う。
- `email` が同じ既存のユーザーがいても、自動では紐付けず 203 とする。`username` が `sub` と同じ別のユーザーがいれば 202 とする。
- 同じ `sub` の同時のリクエストや、キャッシュに未反映のユーザーは、作成時の `username` または `authData` の重複（§5.3 の `unique`）で検出する。その場合はキャッシュ、シートの順に探し直し、見つかったユーザーでログインする。
- `POST /login` は `authData` を受け付けない。Parse SDK の `logInWith` は `POST /users` を使う。
- `authData` を書き込めるのは、ID トークンを検証するこの経路と、マスターキー付きの `PUT /users/:objectId`（§4.2）だけとする。ユーザーの更新などで検証せずに保存すると、他人の `sub` を名乗れてしまうため。

### 6.3 パスワードリセット・メール確認

- メール送信は `EmailProvider` インターフェース（`send({to, subject, text, html})`）で抽象化し、既定実装は Cloudflare Email Service（Workers の送信バインディング）。設定 `email_from`、`app_name`、`public_url` を使う。
  - `text` と `html` はどちらも必須。Worker 内で RFC 5322 の MIME メッセージ（`multipart/alternative`、本文は UTF-8 の Base64、非 ASCII の件名・表示名は RFC 2047）を組み立て、`cloudflare:email` の `EmailMessage` としてバインディング `EMAIL` に渡す。送信元の表示名は `app_name`。
  - アドレスの形式が不正な場合や、件名・表示名が改行などの制御文字を含む場合は送信しない（ヘッダーインジェクション対策）。
  - `email_from` は表示名なしのアドレスとし、そのドメインを Cloudflare Email Service の Email Sending に登録しておく。アカウントのプランによっては、検証済みの宛先にしか送信できない。
  - `EMAIL` バインディングを外した環境やテストでは、配送しない `NoopEmailProvider` を使い、警告（`email_delivery_disabled`、§10）をログに出す。バインディングがあって `email_from` が未設定または不正なら `EmailDisabledError` とする。
  - 送信の失敗は `EmailSendError` とし、送信基盤のエラーコードだけを残す（`email_send_failed`、§10）。宛先とトークンはログにも例外にも出さない。
- `POST /requestPasswordReset`: `email` に一致する `_Users` 行を探し、ランダム 32 バイトのトークンを D1 `email_tokens`（`token`, `user_object_id`, `kind`(`reset` / `verify`), `expires_at`）に保存して、`<public_url>/apps/:appId/request_password_reset?token=…` をメールで送る。ユーザーが見つからなくても 200 を返す（存在の露出を避ける）。有効期限は 1 時間。
- `GET /apps/:appId/request_password_reset`: トークンを検証して新パスワード入力フォームを返す。`POST` で新パスワードを受け取り、再ハッシュして `_Users` を更新、トークンと当該ユーザーの全セッションを失効させる。
- サインアップ時と `email` 変更時に `emailVerified` を FALSE にして確認メールを送る。`GET /apps/:appId/verify_email?token=…` で `emailVerified` を TRUE にする。`POST /verificationEmailRequest` で再送できる。
- `PUT /users/:objectId` で `email` が変わったときの細則は次のとおり。
  - 前と同じ値なら何もせず、`email` も書き込まない（同時に変更された別のアドレスを戻さないため）。ただし、マスターキーで `emailVerified` の TRUE を同時に指定した場合は、別のアドレスが確認済みにならないよう、必ず組で書き込む。変わったときは、変更前のアドレスに届いたリンクを使えないよう、発行済みのトークンを種別によらず失効させる。行を更新する前に行い、失敗したら更新しない。
  - `emailVerified` は、`verify_user_emails` が true なら FALSE にして新しいアドレスに確認メールを送り、false の場合と `email` を削除した場合は空欄にする。マスターキーで TRUE を同時に指定すれば、確認済みとして保存し、メールを送らない。
  - メールは行を更新した後に `waitUntil` で送る。送信の失敗はログに残すだけで、更新は成功として応答する。変更に使ったセッションは有効なままとする。
- サインアップの確認メールは、行を作成した後に `waitUntil` で送る。`public_url` の未設定や送信の失敗はログに残すだけで、サインアップは成功として応答する。ユーザーは `POST /verificationEmailRequest` で再送できる。
- 設定 `verify_user_emails`（既定 false）が true のときのみ確認メールを送る。メールの本文にトークン以外の秘匿情報を含めない。

リンクとメールの送信:

- `public_url` には API のベースパスまで（例 `https://example.com/parse`）を設定する。確認メールのトークンの有効期限も 1 時間とする。`app_name` が未設定なら、本文では `SheetDB` とする。
- トークンの発行とメールの送信は、応答の後に `waitUntil` で行う。応答時間や送信の失敗から、登録の有無を推測されないようにするため。設定の不足や送信の失敗はログにだけ残す。
- 新しいリンクを送るときは、同じユーザーと種別の古いトークンを失効させる。失効と発行は 1 つの D1 バッチで行うため、同時に依頼されても、使えるのは最後に発行したリンクだけになる。
- `POST /verificationEmailRequest` の 205 からは登録の有無が分かる。Parse との互換を優先し、サインアップの 203 でも同じことが分かるため許容する。避けたい場合は `verify_user_emails` を false にする（サインアップの 203 は残る）。

リンク先のページ:

- 新しいパスワードは 8 文字以上とする。トークンを消費する前に検証し、短ければ同じトークンでフォームを再表示する。サインアップには最小の長さを設けない（Parse 準拠）。
- 再設定は、`_Users` のキャッシュの確認（未取得なら取り込む）→ 全セッションの失効 → トークンの消費 → `_password_hash` の書き込み → 全セッションと残りのリセットトークンの失効、の順に行う。取り込みか最初の失効に失敗したら何も変えず、同じリンクでやり直せる。書き込みの後にも失効させるのは、途中で古いパスワードによって作られたセッションを残さないため。書き込みに失敗した場合もトークンは戻さず、メールの再送を求める。
- 再設定とメールの確認、`PUT /users/:objectId` での `password` と `email` の変更（`email` の削除を除く）、`emailVerified` を FALSE にする変更では、書き込みの後に、新しい値がキャッシュに反映されたことを確かめる（§5.3 のとおり、反映の失敗は書き込みの失敗にならないため）。反映されていなければ、そのユーザーの行をキャッシュから除き、`_Users` を期限切れにして次の読み取りで取得し直させる。取得し直すまで、そのユーザーはログインできない。反映の有無にかかわらず `last_write_at` を記録し、書き込みの前に始まった再取得が古い内容を戻すのを防ぐ。再設定で先に取り込んでおくのは（`PUT` では権限の判定のときに取り込む）、未取得のシートの初回の取得が、書き込みと競合しても古い内容を期限切れとして保存するため。
- `verify_user_emails` を false にした後も、送信済みの確認リンクは受け付ける。
- 確認用のトークンには宛先のアドレスを記録し、ユーザーの現在の `email` と完全に一致する場合だけ `emailVerified` を TRUE にする。変更前のアドレスに送ったリンクで、新しいアドレスが確認済みになるのを防ぐため。一致しない場合と、宛先の記録が無い場合（カラムの追加前に発行したトークン）は 410 とする。照合は `SheetWriter` の直列化の中で、シートの最新の行に対して行う（`updateRow` の `expected`）。
- リセット用のトークンにも宛先を記録し、パスワードを書き込むときに同じ方法で照合する。`email` の変更（`PUT /users/:objectId`）では両種別のトークンを失効させるが、それと同時に依頼されたリンクが残りうるため。宛先の記録が無いトークン（この照合の導入前に発行したもの）は照合しない。
- 差し込む値はすべてエスケープする。応答には `Content-Security-Policy`（スクリプトと外部リソース、フレームへの埋め込みを禁止）、`Cache-Control: no-store`、`Referrer-Policy: no-referrer` を付け、トークンの漏えいを防ぐ。

```sql
CREATE TABLE email_tokens (
  token          TEXT PRIMARY KEY,
  user_object_id TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('reset', 'verify')),
  email          TEXT,                        -- リンクの宛先
  expires_at     INTEGER NOT NULL             -- Unix 秒
);
```

- トークンは 32 バイトの乱数を base64url（パディングなし、43 文字）にしたもの。1 回だけ使え、消費は 1 文の `DELETE … RETURNING` で行う。種別が違う場合は拒否し、行は残す。フォーム表示時の検証では消費しない。

### 6.4 マスターキー

`X-Parse-Master-Key` が設定値と一致すれば ACL を無視する。マスターキーは Workers Secret（`MASTER_KEY`）として保持し、比較はタイミング安全に行う。

- 検証は Parse 共通ミドルウェアが、App ID と REST API キーの検証の後に行う。JavaScript SDK が本文で送る `_MasterKey` も同じ扱いとする（§4.1）。
- ヘッダーが無い、または空なら、マスターキーなしの通常のリクエストとして扱う。
- 送られてきたキーが一致しなければ、ルートや ACL に関係なく 403（code 119、`unauthorized`）で拒否する。権限なしのまま続行すると、キーの設定誤りが結果の欠落や 101 として現れ、原因に気付けないため。
- キーが送られてきたのに `MASTER_KEY` が未設定または空なら、一致とはみなさず設定エラー（code 1、HTTP 500、固定メッセージ）とする。ログには Secret 名だけを残す。キーを伴わないリクエストは影響を受けない。
- マスターキー必須の操作（スキーマ、ファイル削除、キャッシュ無効化など）にキーが無ければ、403（code 119、`master key required`）を返す。
- 送られてきたキーと設定値は、レスポンス、ログ、ルートに渡すリクエスト情報（`c.var.parse`）のいずれにも含めない。
- OpenAPI ではセキュリティスキーム `masterKey`（`X-Parse-Master-Key` の `apiKey`）として定義し、マスターキー必須のルートに指定する。

## 7. ファイル

ストレージは `StorageProvider` インターフェース（`packages/server/src/storage/`）で抽象化し、設定 `storage_provider` で切り替える。

| 操作 | 内容 |
|---|---|
| `put(key, body, { contentType, size })` | 本文（ストリームまたはバイト列）を保存し、配信 URL を `{ url }` で返す。`size` は本文の正確なバイト数 |
| `delete(key)` | 削除する。既に存在しない場合も成功として扱う |
| `publicUrl(key)` | 通信せずに配信 URL を組み立てる |

- `key` はハッシュ名（`_Files` の `name` / `storageKey`）。配信はストレージ直結のみなので、本文を読み出す操作は持たない。
- 失敗は `StorageError`（`code` で分類）で表す。設定の不足は `not_configured`。鍵・署名・ファイル名・保存先の生の応答はエラーに含めない。

保存先:

- `s3`: S3 互換 API。Cloudflare R2（`https://<account>.r2.cloudflarestorage.com`）、AWS S3、MinIO などに同じコードで接続する。R2 専用バインディングは使わない。署名は `aws4fetch`。設定 `s3_endpoint` / `s3_bucket` / `s3_region`、Secret `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`。
- `google_drive`: Drive API v3。セットアップで取得した Google リフレッシュトークンを流用する（スコープ `drive.file` はアプリが作成したファイルへのアクセスを含む）。設定 `google_drive_folder_id` のフォルダ配下に保存する。

S3 互換プロバイダー（`s3`）の動作:

- バケットはパス形式（`{s3_endpoint}/{s3_bucket}/{key}`）で指定する。仮想ホスト形式には対応しない。
- 本文は Worker のメモリに溜めずに転送する。SigV4 のペイロードハッシュは `UNSIGNED-PAYLOAD` とし、`Content-Length` を付けるためストリームは `FixedLengthStream` に通す。`size` と実際の長さが違えば `size_mismatch` で中断し、ファイルは保存されない。`size` が 0 のストリームは、終端を確かめてから送る。
- ストリームは読み直せないため、失敗しても自動では再試行しない。リダイレクトにも従わない。
- `key` はハッシュ名の形式だけを受け付ける（`invalid_key`）。3xx / 4xx は `request_rejected`、429 / 5xx は `unavailable`、通信エラーは `network_error`。
- 削除で 404 が返ったら、応答のコードが `NoSuchKey` の場合だけ成功とする。バケット名や接続先の誤りによる 404 は `request_rejected` にする。
- 配信 URL は `s3_public_base_url` + `/` + キー。未設定なら `{s3_endpoint}/{s3_bucket}/{key}` とする（匿名で読める AWS S3 / MinIO のバケット向け）。
- バケットの公開設定は行わない。匿名の読み取り（`s3:GetObject`）は、バケット側であらかじめ許可しておく。

R2 の設定:

- `s3_endpoint` は `https://<account>.r2.cloudflarestorage.com`（ダッシュボードが表示する URL の末尾のバケット名は含めない）、`s3_region` は `auto`。
- `s3_public_base_url` は必須。R2 の S3 API は匿名で読めないため、バケットに接続したカスタムドメイン（または `r2.dev` の公開 URL）を指定する。未設定なら `not_configured` になる。
- `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` には、対象バケットの「オブジェクトの読み取りと書き込み」だけを許可した R2 API トークンの値を使う。

共通の流れ:

- `POST /files/:fileName`: 本文をストリームでストレージに保存。ストレージ上のキー（Drive ではファイル名）は元のファイル名を使わず、`SHA-256(objectId + 元のファイル名 + ランダム 16 バイト)` を 16 進 64 文字にしたものに元の拡張子（小文字）を付けたハッシュ名にする（例: `3f9a…c2.png`）。拡張子は最後のドットより後ろが英数字 1〜10 文字のときだけ付け、`.png` のようなドットで始まるだけの名前には付けない。`_Files` に行を追加し、`name` = ハッシュ名、`originalName` = 元のファイル名（パス区切りと制御文字を除き、255 文字で切り詰める）、`provider` にどちらへ保存したかを記録する（要件 §12 #16）。
  - 行の ACL は、アップロードしたユーザーの read のみとする。マスターキーでのアップロードでは権限を付けず、マスターキーでのみ読める（§2.5、§3.3）。以前の版が `default_acl` で書いた行は変更しないので、一覧に出したくなければシートで `_public_read` を FALSE にする。
  - 他のユーザーに URL を渡すには、`File` 型の値（`{"__type":"File","name","url"}`）をオブジェクトのフィールドに保存する。値は親オブジェクトの一部として返すため、親オブジェクトの ACL で守られ、`_Files` の ACL は関与しない。
  - ストレージ、`_Files` の順に書く。ストレージへの保存に失敗したら行を追加せず、途中まで保存されたファイルが残らないよう削除を試みる。
  - 行の追加に失敗したら、保存したファイルを削除する。Sheets の応答だけが失われて行が書かれている場合があるため、結果の分からない失敗では先に行の空欄化を試みる。空欄化もできなければ、行だけが残って配信 URL が切れるのを避けるため、ファイルを残す。
- 配信 URL はストレージ直結のみ。Worker 経由の配信エンドポイントは持たない。`s3` は設定 `s3_public_base_url`（R2 カスタムドメインや公開バケットの URL）+ キー、`google_drive` はアップロード後に「リンクを知る全員が閲覧可」の権限を付与して `https://drive.google.com/uc?id=<fileId>` を返す。ハッシュ名により URL は推測不能だが、URL を知る者は誰でも取得できる。`_Files` の ACL はメタ情報の取得（`GET /classes/_File`、§4.2）にのみ効く。削除はマスターキー必須のため、ACL は関与しない。
- `DELETE /files/:fileName`: マスターキー必須。`:fileName` はハッシュ名。ストレージから削除し、`_Files` の行を空欄化。
  - 保存先は現在の `storage_provider` ではなく、行の `provider` で選び、`storageKey` のファイルを削除する。保存先を切り替えた後も、以前のファイルを削除するには元の保存先の設定と Secret を残しておく。
  - ストレージ、`_Files` の順に消す。ストレージからの削除に失敗したら行を変更しない。行の空欄化に失敗したら、ファイルは消えて行だけが残る。`delete` は既に無いファイルも成功とするため、同じリクエストを再送すれば行を消せる。
  - 行がキャッシュにだけ残り、シートに無ければ、キャッシュから除いて成功とする。
- `File` 型のフィールドは参照だけを持つ（形式は §2.2）。アップロードの応答の `name` と `url` に `__type: "File"` を付けて保存し、保存した値をそのまま返す。
  - 保存時に、`name` が `_Files` にあるかと、`url` が正しい配信 URL かは確かめない。`name` が無いか空、`url` が文字列でない値は 111 とする。
  - フィールドの置き換えや `Delete` 操作、オブジェクトの削除をしても、ファイル本体と `_Files` の行は残す（Parse Server 準拠）。消すには `DELETE /files/:fileName` を使う。
  - 逆に、`DELETE /files/:fileName` でファイルを消しても、それを指すフィールドは書き換えない。残った参照の `url` は配信されなくなるので、必要ならフィールドも更新する。
- 上限サイズは設定 `max_file_size_bytes`（既定 50 MB）。

Google Drive プロバイダー（`google_drive`）の動作:

- 必要な設定は `google_drive_folder_id` / `google_refresh_token` と、Secret `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`。アクセストークンは Sheets と共用する（§5.5）。
- OAuth スコープは `drive.file` で足りる。セットアップの同意画面で要求し、保存先フォルダは Picker で選ばせる（§8.2）。`drive.file` ではアプリが作成したか、Picker で選ばれたものにしか触れないため、手で入力したフォルダ ID には保存できない。
- `put` は再開可能アップロードを使う。(1) `{ name: key, parents: [フォルダ ID] }` でアップロード先を確保し、(2) 本文を 1 回の `PUT` でメモリに溜めずに転送し、(3) `{ role: "reader", type: "anyone" }` の権限を付与する。(3) に失敗したらファイルを削除してエラーを返す。
- ファイル ID は Drive が割り当てるため、キーから配信 URL は組み立てられない。URL は `put` の戻り値を `_Files.url` に保存して使う。`publicUrl` の引数はこの保存先に限りファイル ID で、キーを渡すと `invalid_key` になる。
- `_Files` にファイル ID の列は持たない。`delete(key)` はフォルダ内を名前（= キー）で検索して見つかったものをすべて完全に削除する（ゴミ箱のファイルも URL で開けるため対象に含める）。同じインスタンスで `put` したファイルは、検索に反映される前でも覚えている ID で削除する。見つからない場合と 404 は成功とする。
- 本文の転送以外は §5.4 と同じ間隔で最大 3 回再試行し、401 はトークンを取り直して 1 回だけ再試行する。本文は読み直せないため、転送は再試行しない。転送の期限は 10 分とする。
- 429 / 5xx / クォータ超過の 403 と、解釈できない応答は `unavailable`、その他の 3xx / 4xx は `request_rejected`、通信エラーは `network_error`、長さの不一致は `size_mismatch`。リフレッシュトークンの失効は `request_rejected`（`google_refresh_token`）。
- 転送の応答を受け取れなかったときは、公開されていないファイルがフォルダに残ることがある。

## 8. セットアップ

### 8.1 CLI ウィザード（`npx sheetdb@latest init`）

1. Cloudflare ログイン確認（`wrangler whoami`）。未ログインなら `wrangler login` を案内。
2. プロジェクト名 / Worker 名 / 任意のカスタムドメイン。
3. D1 データベースを作成。ファイルストレージを選択: S3 互換（R2 を選んだ場合は `wrangler r2 bucket create` と R2 の S3 API トークン作成を案内。どちらもバケット / エンドポイント / リージョン / 配信 URL のベース / 鍵を入力。リージョンは R2 なら `auto` を既定にし、配信 URL は R2 では必須、他は省略可）、または Google Drive（保存先フォルダは Web 画面で選択）。
4. Google Cloud の OAuth クライアント ID / シークレットを入力（作成手順を画面に表示）。種類は「ウェブ アプリケーション」、リダイレクト URI は `https://<host>/setup/oauth/callback`。続けて、Google Picker に渡すブラウザ API キー（`google_api_key`。`setDeveloperKey` 用）とプロジェクト番号（`google_project_number`。`setAppId` 用で、スコープ `drive.file` では必須）を入力。どちらもブラウザに公開される値なので `settings` に保存し、API キーは HTTP リファラー（Worker のホストと `https://docs.google.com/*`）で制限するよう案内する。
5. Application ID とマスターキーを自動生成して表示（再表示不可である旨を明示）。
6. 任意: Auth0 ドメイン / クライアント ID。
7. キャッシュ TTL、API からのシート作成可否などの既定設定。
8. D1 マイグレーション、`settings` の D1 `configs` への書き込み、`wrangler secret put`、`wrangler deploy` を実行（§8.1.3）。
9. ワンタイムのセットアップトークンを発行し、ブラウザで `https://<worker>/setup?token=...` を開く。
10. 完了を CLI 側でポーリングし、エンドポイント URL / Application ID / マスターキーをまとめて表示。設定を `sheetdb.config.json`（秘匿情報を含まない）に保存。
11. 任意: 自動デプロイ用の secrets を GitHub Actions に登録する（§8.1.5）。

#### 8.1.1 設定ファイル（`sheetdb.config.json`）

```json
{
  "version": 1,
  "projectName": "My App",
  "workerName": "my-app",
  "customDomain": "api.example.com",
  "d1DatabaseId": "11111111-2222-4333-8444-555555555555",
  "endpoint": "https://api.example.com",
  "githubActionsSecrets": true,
  "settings": {
    "storage_provider": "s3",
    "cache_ttl_seconds": 1800,
    "allow_create_sheet_via_api": true
  },
  "secrets": ["MASTER_KEY", "GOOGLE_CLIENT_SECRET"]
}
```

| 項目 | 必須 | 内容 |
|---|---|---|
| `version` | ○ | ファイル形式のバージョン。現在は `1` |
| `projectName` | ○ | プロジェクト名（1〜100 文字） |
| `workerName` | ○ | Worker 名。英小文字・数字・ハイフンの 1〜63 文字 |
| `customDomain` | - | カスタムドメイン（ホスト名のみ） |
| `d1DatabaseId` | - | 作成した D1 データベースの ID。あれば再実行時に作成せず、これを使う |
| `endpoint` | - | デプロイ先のオリジン（`https://` とホスト名のみ） |
| `githubActionsSecrets` | - | 自動デプロイ用の secrets を GitHub Actions に登録したら `true`（§8.1.5）。値は入れない |
| `settings` | ○ | D1 `configs` に入れる秘匿でない値。キー名は §8.3 と同じで、すべて省略可 |
| `secrets` | ○ | 登録済みの Workers Secret の**名前**。値は入れない。1 件も無ければ空配列 |

- `settings` に書けるキーは `storage_provider`、`s3_endpoint`、`s3_bucket`、`s3_region`、`s3_public_base_url`、`cache_ttl_seconds`、`allow_create_sheet_via_api`、`allow_add_column_via_api`、`auth0_domain`、`auth0_client_id`、`email_from`、`app_name`、`public_url`、`verify_user_emails`、`google_api_key`、`google_project_number`。
- 未知のキーは拒否する。URL は認証情報・クエリ・フラグメントを含むものを拒否する。検証エラーに入力値は表示しない。
- このファイルがあることはセットアップの完了を意味しない。外部リソースを作るステップは、途中で失敗しても再実行できるよう、その時点の設定を保存してよい。

#### 8.1.2 CLI の実行方法

- CLI は npm パッケージ `sheetdb`（`packages/cli`）として配布し、`npx sheetdb@latest init` で実行する。`@sheetdb/shared` はビルド時に同梱する内部パッケージで、npm には公開しない。
- npm への公開は GitHub Release を契機に `.github/workflows/publish.yml` が行う（Trusted Publishing。手順は `docs/deploy.md` §13）。リポジトリの `version` は `0.0.0` に固定し、公開時にタグ `v<semver>` から決める。プレリリースは dist-tag `next`、それ以外は `latest` で公開する。
- `sheetdb init` は端末で対話する。`--yes`（`-y`）を付けると質問せず、フラグ → 環境変数（`SHEETDB_*`）→ 既存の設定ファイル → 既定値の順に値を決める。`projectName` には既定値が無い。対話モードでも、フラグか環境変数で渡した項目は質問しない。一覧は `sheetdb --help` に表示する。
- 保存先は `--config <パス>` で変更できる（既定はカレントディレクトリの `sheetdb.config.json`）。
- 設定ファイルが既にあれば、対話モードでは確認し、`--yes` では `--force` が無い限りエラーにする。更新時は現在の値を引き継ぐ。内容が不正なファイルは `--force` でも上書きしない。
- 秘匿情報は、履歴やプロセス一覧に残るためフラグでは受け付けない。対話モードでは非表示で入力し、`--yes` では環境変数だけで受け取る（例: `SHEETDB_GOOGLE_CLIENT_SECRET`）。
- 入力された Workers Secret の値は、Secret 名をキーにして `ctx.answers` に入れ（例: `ctx.answers.GOOGLE_CLIENT_SECRET`）、手順 8 で登録するまでメモリにだけ置く。`GOOGLE_CLIENT_ID` は秘匿情報ではないためフラグでも渡せるが、同じ方法で受け渡す。
- 入力項目としての「R2 を使うか」（`--use-r2`）は案内と検証を切り替えるためだけのもので、保存しない。`--yes` で省略したら、エンドポイントのホスト名から判定する（エンドポイントも無ければ R2 とみなす）。
- Google Drive を選んだら S3 の鍵は登録しない。既存の設定ファイルにある `s3_*` はそのまま残す。
- 任意の文字列（`customDomain`、Auth0、メール、`public_url`、R2 以外の `s3_public_base_url`）は、空の回答で設定を消す。フラグでは空文字を渡す（環境変数の空文字は未指定とみなす）。
- Auth0 はドメインと Client ID の両方を必要とし、ドメインを消したら Client ID も消す。`verify_user_emails` を true にするには `email_from` と `public_url` が必要（確認メールを送れないと、登録したユーザーがログインできなくなるため）。対話モードでは、どちらかが無ければ質問せず false にする。
- 設定ファイルの `secrets` には、登録が済んでから名前だけを追加する。`secrets` に名前がある Secret は入力を省略でき、その場合 `ctx.answers` には入らず、登録済みの値を変更しない。Worker 名を変えたら、Secret は Worker ごとに登録するものなので `secrets` を空に戻す。
- 終了コードは成功 0、エラー 1、利用者による中断 130。
- 処理は `SetupStep { id, run(ctx) }` の配列（`packages/cli/src/steps/index.ts` の `SETUP_STEPS`）として順に実行する。

#### 8.1.3 Cloudflare の自動設定

wrangler は `packages/server` が依存するものを子プロセスとして実行する。パッケージ `sheetdb` は Worker 本体を含まないため、取得したリポジトリの中で実行する必要がある。`packages/server/wrangler.toml` は、CLI の置き場所、カレントディレクトリの順に、それぞれ親ディレクトリへたどって探す。

1. `cloudflare-account` ステップ: `wrangler whoami --json` でログインを確認する。使うアカウントは `wrangler.toml` の `account_id`、環境変数 `CLOUDFLARE_ACCOUNT_ID`、ログイン中の唯一のアカウントの順に決める。`account_id` が 1 行の単純な文字列でなければ、ほかの値を使わずエラーにする。アカウントが複数あり、環境変数 `CLOUDFLARE_ACCOUNT_ID` も `wrangler.toml` の `account_id` も無ければ、一覧を示して止まる。
2. `deploy` ステップ（全回答がそろった後）: 次の順に実行する。失敗したらそこで止まる。
   1. `wrangler d1 create <workerName>-db`。`d1DatabaseId` があれば省略する。同名のデータベースがあっても流用せずエラーにする（使う場合は利用者が `d1DatabaseId` に書く）。
   2. `packages/server/wrangler.toml` の `binding = "DB"` のブロックの `database_id` と、`RATE_LIMITER` の `namespace_id`（§4.6）を書き換える。ほかの内容は変えない。`namespace_id` は Worker 名の SHA-256 から決めた 31 ビットの正の整数で、同じアカウントのほかの Worker とカウンターを共有しないようにする。手で変えた値も再実行時に上書きする。`[[ratelimits]]` が無ければ何もしない。どちらの値も、1 行の単純な文字列でなければエラーにする。
   3. `wrangler d1 migrations apply DB --remote`。
   4. `settings` を D1 `configs` に反映する。SQL を一時ファイルに書き、`wrangler d1 execute DB --remote --yes --file <一時ファイル>` で実行して、成否によらず削除する。サーバー側に書き込み API は設けない。
      - 値は §8.3 の保存形式の文字列にして upsert する。`created_at` は維持し、`updated_at` は現在時刻にする。
      - 設定ファイルを正とし、`settings` に書けるキー（§8.1.1）のうちファイルに無いものは削除する。それ以外のキー（`spreadsheet_id`、`google_refresh_token`、`google_drive_folder_id`、`setup_*` など）には触れない。
      - 再実行時も毎回書き込む。セットアップ画面が Picker 用の値を使うため、ブラウザを開く前に済ませる。
   5. 未登録の `APPLICATION_ID`（16 バイトの乱数の 16 進表記）、`MASTER_KEY`（32 バイトの乱数の 16 進表記）、`CONFIG_ENCRYPTION_KEY`（32 バイトの乱数の Base64）を生成する。登録に失敗しても値を失わないよう、Application ID とマスターキーは登録前に 1 回だけ表示する。`CONFIG_ENCRYPTION_KEY` は利用者が使わないため表示しない。`--yes` では出力が CI のログに残るため、マスターキーを生成せず環境変数 `SHEETDB_MASTER_KEY` で受け取る。未登録で指定も無ければ、D1 を作る前に止まる。
   6. `ctx.answers` に値のある Secret を `wrangler secret put <名前> --name <workerName>` で登録する。値は標準入力で渡し、登録した名前を `secrets` に加える。Worker が無ければ最初の登録時に wrangler が作る。アカウントに `workers.dev` のサブドメインが無いとここで失敗するため、登録方法を案内して止まる（自動では登録しない）。
   7. `wrangler deploy --name <workerName>`（カスタムドメインがあれば `--domain` を付ける）。`WRANGLER_OUTPUT_FILE_PATH` の構造化出力で完了を確認し、公開 URL を取得して `endpoint` に保存する。

- D1 の作成、Secret の登録、デプロイのたびに設定ファイルを保存し、再実行時は済んだ作成を繰り返さない。
- Worker 名を変えて再実行すると別の Worker になるため、`d1DatabaseId`・`endpoint`・`secrets` を引き継がない。前の Worker と D1 は削除しない。
- 対話モードの `wrangler deploy` は端末を直接使い、`workers.dev` サブドメインの登録や、カスタムドメインの既存レコードの置き換えを wrangler が確認する。`--yes` では確認できず、既存の DNS レコードや他の Worker の割り当ては置き換えられる。

#### 8.1.4 ブラウザでの Google 連携

デプロイ後の `setup-browser` ステップが、§8.2 の画面を開いて完了を待つ。

1. `POST <endpoint>/parse/_sheetdb/setup/token` を Application ID とマスターキーのヘッダー付きで呼ぶ。デプロイ直後は DNS や証明書が反映されていないことがあるため、通信エラー・5xx・429・Parse 形式でない応答は 3 秒間隔で最大 5 分再試行する。
2. `<endpoint>/setup?token=...` を既定のブラウザ（`open` / `xdg-open` / `start`）で開く。開けなければ URL を表示する。
3. `GET <endpoint>/parse/_sheetdb/setup/status` を 3 秒間隔で最大 30 分呼び、`state` が `completed` になるのを待つ。
4. エンドポイント URL（`<endpoint>/parse`）、Application ID、マスターキーを表示する。

- マスターキーがほかのホストに渡らないよう、リダイレクトには従わない。
- 登録済みの Secret は読み出せないため、再実行時は Google 連携を行うかを確認し、行う場合だけ Application ID とマスターキーを入力してもらう。
- `--yes` では画面を操作する人がいないため、このステップはトークンを発行せず、エンドポイント URL と、対話モードで実行する案内だけを表示する。

#### 8.1.5 GitHub Actions の secrets の登録

最後の `github-actions` ステップが、自動デプロイのワークフローに必要な `CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_API_TOKEN` を、リポジトリの Actions secrets に登録する。任意のステップで、デプロイと Google 連携は済んでいるため、登録できなくても `init` は失敗させない。

1. `git remote -v` の push 先から github.com のリポジトリを探し、`gh auth status --active --hostname github.com` でログインを確認する。`gh` が無い、未ログイン、GitHub の remote が無い場合は、手で登録するコマンド（値は含めない）を表示して終わる。
2. 対象のリポジトリ名を示し、登録するかを尋ねる（既定は「いいえ」）。複数のリポジトリがあれば選んでもらう（初期値は `origin`）。
3. API トークンの作成 URL と必要な権限を表示し、トークンを非表示で入力してもらう。空の入力なら登録をやめる。
4. `GET https://api.cloudflare.com/client/v4/user/tokens/verify` で有効性を確認する。アカウント所有のトークン（接頭辞 `cfat_`）はこの API では確認できないため、`/accounts/<アカウント ID>/tokens/verify` を使う。接頭辞が無い旧形式は所有者を見分けられないため、前者で確認できなければ後者でも確認する。有効でなければ理由を表示して入力し直してもらう。確認できるのはトークンが有効なことだけで、権限が足りるかは確認しない。
5. `gh secret set <名前> --repo github.com/<owner>/<repo>` で 2 つを登録する。値は標準入力で渡し、ログ、エラーメッセージ、設定ファイルに残さない。アカウント ID は、デプロイに使ったもの（§8.1.3）を使う。
6. 両方を登録できたら `githubActionsSecrets` を `true` にして保存する。途中で失敗したら `true` にせず、理由と手で登録するコマンドを表示する。

- `githubActionsSecrets` が `true` なら、再実行時は尋ねない。`--github-actions-secrets true`（`SHEETDB_GITHUB_ACTIONS_SECRETS`）を付けると、登録済みでも登録し直す。`false` を付けると尋ねない。
- `--yes` ではこのステップを行わない。

### 8.2 Google の Web 画面

1. `/setup` はセットアップトークンが有効な間だけ応答する。それ以外は 410 の HTML を返す。
2. Google OAuth 同意（スコープ: `https://www.googleapis.com/auth/drive.file`。Picker で選んだファイルにのみアクセスできる最小スコープ）。
3. Google Picker でスプレッドシートを選択。
4. リフレッシュトークンを AES-GCM で暗号化して D1 `configs` に保存。スプレッドシート ID も保存。
5. Google Drive を選んだ場合は Picker で保存先フォルダを選択し、フォルダ ID を保存。
6. `_Users` / `_Groups` / `_Files` が無ければヘッダー行とメタデータ行付きで作成。既にある場合は必須カラムのうち欠けているものをヘッダー行末尾に追加し、2 行目にメタデータを書き込む（既存の行は変更しない）。
7. セットアップトークンを失効させ、完了を表示。

#### セットアップトークンと状態の確認

CLI は次の 2 つのエンドポイントを使う。どちらもベースパス配下にあり、マスターキー必須。

- `POST /_sheetdb/setup/token`: `{"token", "expiresAt"}` を返す。トークンは 32 バイトの乱数の base64url で、有効期間は 30 分。D1 には SHA-256 だけを保存する。発行すると以前のトークンは無効になる。セットアップの完了後も、やり直すために発行できる。
- `GET /_sheetdb/setup/status`: `{"state", "spreadsheetId"?, "completedAt"?}` を返す。`state` は `pending` か `completed`、`completedAt` は `completed` のときだけ返す。日時はどちらも ISO 8601 文字列。
- `completed` は、`spreadsheet_id` と `setup_completed_at` があり、トークンが削除済みであること。トークンは完了時にだけ削除するため、再発行後に放置して期限が切れた場合は `pending` のままになる。このとき、保存済みの設定による API の動作には影響しない。
- 画面（`/setup` 以下）はベースパスの外に置き、`Cache-Control: no-store` と `Referrer-Policy: no-referrer` を付ける。ページの表示ではトークンを消費しない。

#### Google OAuth

- `/setup/oauth/start?token=...` は `access_type=offline`、`prompt=consent` で同意画面へリダイレクトする。リダイレクト URI は `https://<worker>/setup/oauth/callback`（画面を開いたオリジン）で、Google Cloud の OAuth クライアント（ウェブ アプリケーション）に登録しておく。
- `state` は 32 バイトの乱数で、セットアップトークンと組にした SHA-256 だけを D1 に保存する。1 回使うか、`/setup/oauth/start` を開き直すか、トークンを再発行すると無効になる。
- セットアップトークンを持たないブラウザからのコールバック（CSRF）を拒否するため、セットアップトークンを `HttpOnly`、`SameSite=Lax`、`Path=/setup` の Cookie（https では `Secure`）に入れ、`state` と合わせて確かめる。同じトークンを持つ別のブラウザは区別しない（トークンがあれば、自分でログインをやり直せるため）。トークンそのものは Google に送らない。
- 認可コードは 1 回しか使えないため、交換に失敗しても再試行せず、ログインのやり直しを案内する。スコープ `drive.file` が許可されていない場合や、リフレッシュトークンが返らない場合も保存しない。
- リフレッシュトークンはログインに成功した時点で上書きする。キャッシュ済みのアクセストークンは、リフレッシュトークンが変わると使われなくなる（§5.5）。再セットアップで別の Google アカウントを使うと、シートを選び終えるまで API がエラーになりうる。

#### Google Picker

- `/setup/picker` は `https://apis.google.com/js/api.js` から Picker を読み込む。スプレッドシートを選んで保存した後、`storage_provider` が `google_drive` なら `?target=folder` でフォルダを選ばせる。
- Picker に渡すアクセストークンは、画面を開くたびにリフレッシュトークンから取得し直し、D1 や Cookie には保存しない。セットアップトークンの Cookie を持つブラウザにだけ返す。スコープは `drive.file` なので、このトークンで触れるのは利用者が選んだファイルに限られる。
- Picker には次の 2 つの設定を必ず渡す。どちらも必須で、未設定なら Picker の画面に不足しているキー名を表示し、Google には問い合わせない。
  - `google_api_key`: `setDeveloperKey` に渡すブラウザ用 API キー。OAuth クライアントと同じプロジェクトで作る。ブラウザに公開されるため、Google Cloud で Google Picker API と HTTP リファラーに制限しておく。Picker は `docs.google.com` の iframe で動くため、リファラーには Worker のホスト（`https://<worker>/*`）と `https://docs.google.com/*` の両方を含める。
  - `google_project_number`: `setAppId` に渡す Google Cloud のプロジェクト番号（数字列）。スコープ `drive.file` では、これが無いと選んだファイルへの権限がアプリに付かない。
- Google Cloud のプロジェクトで Google Picker API、Google Sheets API、Google Drive API（Google Drive に保存する場合）を有効にしておく。
- `POST /setup/select` はフォーム形式で `token` と、`spreadsheetId` か `folderId` のどちらか一方を受け取る。リフレッシュトークンで実際に開けること（フォルダはファイルを追加できること）を確かめてから保存する。スプレッドシートを保存したら、以前の内容を返さないよう D1 のキャッシュをすべて破棄する。
- CSP で、スクリプトは nonce 付きのものと Google の配信元に、画面の埋め込みは Google に限る。`Referrer-Policy` はこの画面だけ `strict-origin` とする。

#### 完了処理

- 最後の選択を保存したら、続けて既定シートを用意する（`ensureDefaultSheets`）。カラムの追加位置が競合しないよう、書き込みと同じ Durable Object（§5.3）で、既定シートへの書き込みと直列化して実行する。書くものが無かった場合は、`_Users` の `objectId` の見出しに同じ値を書き、閲覧専用でないことを確かめる。この見出しを数式で入力していた場合、数式は残らず、同じ表示値の文字列に置き換わる。
- 用意できたら D1 のキャッシュを破棄し、`setup_completed_at` の保存と、`setup_token_hash` / `setup_token_expires_at` / `setup_oauth_state_hash` の削除を不可分に行う。処理中にトークンが再発行されるか、別のスプレッドシートが選ばれた場合は完了とせず、トークンも消さない。
- 途中で失敗したらトークンを残し、期限内なら選択からやり直せるようにする。用意済みのシートとカラムは変更しない。
- 完了後にやり直すには、トークンを再発行する。完了するまで `state` は `pending` に戻る。

### 8.3 設定（D1 `configs`）

```sql
CREATE TABLE configs (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,             -- 秘匿値は暗号化済みの文字列
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
```

| key | 既定 | 説明 |
|---|---|---|
| `spreadsheet_id` | - | 対象スプレッドシート |
| `google_refresh_token` | - | 暗号化済み |
| `cache_ttl_seconds` | 1800 | キャッシュ TTL。60〜86400（1 分〜1 日） |
| `allow_create_sheet_via_api` | true | API からのシート作成 |
| `allow_add_column_via_api` | true | API からのカラム追加 |
| `default_acl` | `{"*":{"read":true,"write":true}}` | 既定 ACL（Parse Server 準拠） |
| `session_ttl_seconds` | 31536000 | セッション有効期間 |
| `query_limit_max` | 1000 | `limit` の上限 |
| `max_file_size_bytes` | 52428800 | ファイル上限 |
| `storage_provider` | `s3` | `s3` / `google_drive` |
| `s3_endpoint` / `s3_bucket` / `s3_region` | - | S3 互換接続先（R2 含む） |
| `s3_public_base_url` | - | ストレージ直結の配信 URL のベース（R2 カスタムドメインなど） |
| `email_from` / `app_name` / `public_url` | - | メール送信元、メール本文のアプリ名、リンクのベース URL |
| `verify_user_emails` | false | サインアップ時にメール確認を要求するか |
| `google_drive_folder_id` | - | Drive 保存先フォルダ |
| `google_api_key` | - | Google Picker に渡すブラウザ用 API キー（必須、§8.2） |
| `google_project_number` | - | Google Picker に渡す Google Cloud のプロジェクト番号。数字列（必須、§8.2） |
| `require_rest_api_key` | false | `X-Parse-REST-API-Key` の必須化 |
| `rate_limit_enabled` | true | レート制限の有効化（§4.6） |
| `log_level` | `info` | 出力するログの最低レベル。`debug` / `info` / `warn` / `error`（§10）。CLI では尋ねず、D1 を直接書き換えて変更する |
| `log_retention_days` | 7 | D1 に保存したログの保持期間（日）。1〜90 の整数（§10.5）。CLI では尋ねない。削除はログの保存に合わせて行い、Cron Trigger は要らない |
| `auth0_domain` / `auth0_client_id` | - | Auth0 |
| `setup_token_hash` / `setup_token_expires_at` | - | セットアップトークンの SHA-256（base64url）と有効期限（Unix 秒）。完了時に削除（§8.2） |
| `setup_oauth_state_hash` | - | 進行中の Google OAuth の `state` を確かめるハッシュ（§8.2） |
| `setup_completed_at` | - | 最後にセットアップを完了した日時（Unix 秒） |

Secrets（Workers Secret）: `APPLICATION_ID`、`MASTER_KEY`、`REST_API_KEY`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`CONFIG_ENCRYPTION_KEY`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`。

キャッシュの先回り更新（§5.2）には設定キーが無く、`wrangler.toml` の Cron Trigger の有無で切り替える。

#### 値の保存形式

`configs.value` はキーごとの型に応じて次の文字列で保存する。

| 型 | 保存形式 |
|---|---|
| 文字列 | そのまま（空文字は不正な値として扱う） |
| 整数 | 0 以上の十進表記（例: `1800`） |
| 真偽値 | `true` / `false` |
| `default_acl` | Parse 形式 ACL の JSON |

- 既定値は行が無い場合だけ適用する。既定値の無いキーは未設定（`undefined`）になる。
- 保存されている値が不正な場合は既定値で代用せず、エラーにする。
- `cache_ttl_seconds` は範囲外の値も不正とする。短すぎると Sheets API のクォータ（§5.4）を使い切り、長すぎるとシートでの編集が反映されないため。範囲は `@sheetdb/shared` の `CACHE_TTL_SECONDS_RANGE` で定義する。
- 必須の Secret は、それを使う機能が読み出す時点で検査する。空文字は未設定として扱う。

#### 秘匿値の暗号化

`google_refresh_token` は AES-256-GCM で暗号化し、次の形式で保存する。

```
v1:<IV の Base64>:<暗号文の Base64>
```

- 鍵は `CONFIG_ENCRYPTION_KEY`。32 バイトの乱数を Base64 で表したもの（`openssl rand -base64 32` で生成できる）。
- IV は 12 バイトの乱数で、暗号化のたびに生成する。
- 暗号文の末尾には 128 ビットの認証タグが付く（WebCrypto の出力のまま）。平文は UTF-8、追加認証データは使わない。
- 先頭の `v1` は形式のバージョン。未知のバージョンや認証の失敗はエラーにし、平文として扱わない。
- エラーに含めてよいのは設定キー名と Secret 名だけとし、値・暗号文・鍵は含めない。

## 9. テスト方針

- ユニット: ACL 変換・評価、2 行目メタデータの検証と既定値適用、値のエンコード、where → SQL 変換、位置情報クエリ、パスワードハッシュ、ファイル名のハッシュ化、メールトークン。
- 統合: `@cloudflare/vitest-pool-workers` で D1 / R2 / Durable Object を含めて実行。Sheets API はテスト用スプレッドシートに対して実行する（CI では秘匿情報をシークレットで注入）。
  - `packages/server` のテストはすべて Workers ランタイム上で動く。`test/apply-migrations.ts` が `drizzle/` のマイグレーションをテスト用 D1 に適用し、テストからは `cloudflare:workers` の `env.DB` で参照する。D1 の状態はテストファイル間では分離され、同じファイル内では共有される。
  - Workers ランタイムでは v8 カバレッジを使えないため、`packages/server` のカバレッジは Istanbul で計測する。
  - `@cloudflare/vitest-pool-workers` 0.23.0 同梱の workerd は `wrangler.toml` の `compatibility_date` に対応していないため、テストだけ `vitest.config.ts` で 2026-08-22 に下げている。
  - S3 互換ストレージの結合テスト（`src/storage/s3.integration.test.ts`）は、環境変数 `S3_TEST_ENDPOINT` を指定したときだけ動く。ほかに `S3_TEST_BUCKET` / `S3_TEST_REGION` / `S3_TEST_ACCESS_KEY_ID` / `S3_TEST_SECRET_ACCESS_KEY` と、必要なら `S3_TEST_PUBLIC_BASE_URL` を渡す。匿名で読めるテスト専用のバケットを使い、鍵には一覧（`s3:ListBucket`）も許可する。push / PR の CI では実行しない。実行方法は §9.1。
  - Google Sheets の結合テスト（`src/sheets/sheets.integration.test.ts`）は、環境変数 `TEST_SPREADSHEET_ID` / `TEST_GOOGLE_CLIENT_ID` / `TEST_GOOGLE_CLIENT_SECRET` / `TEST_GOOGLE_REFRESH_TOKEN` がすべて揃ったときだけ動く。
    - 準備: Google Cloud で Google Sheets API を有効にし、OAuth クライアント（ウェブ アプリケーション）のリダイレクト URI に `http://localhost:8765/callback` を登録する。環境変数 `GOOGLE_CLIENT_ID` と `GOOGLE_CLIENT_SECRET` を設定し、GitHub CLI（`gh`）にログインしてから、`packages/server` で `node scripts/get-test-credentials.mjs --register` を実行する。ブラウザで許可すると、スコープ `drive.file` のトークンでスプレッドシート `sheetdb-test` を作り、上の 4 つの値をカレントリポジトリの GitHub Actions のシークレットに登録する。値は表示しない。`gh` が無い、ログインしていない、GitHub の remote が無い場合は、認可を始める前に終了コード 1 で止まる。`--run` も付けると、登録後に `integration.yml` を実行し、その URL を表示する。`--register` を付けなければ登録せず、4 つの値を端末に 1 回だけ表示する（ローカルで実行するとき用）。`drive.file` ではアプリが作ったファイルしか扱えず、ほかのスプレッドシートの ID では 404 になるため、スプレッドシートは手作業で用意しない。OAuth 同意画面の公開ステータスが「テスト」だと、リフレッシュトークンは 7 日で失効する。失効したら `--register` を付けて実行し直す（4 つとも登録し直される）。
    - ローカルでの実行: 4 つの環境変数を設定し、`pnpm --filter @sheetdb/server run test:integration:sheets` を実行する。
    - CI での実行: 上の `--register` で GitHub Actions のシークレットに登録すると、`.github/workflows/integration.yml` が main への push と手動実行で動かす。プルリクエストでは動かさない。4 つとも未登録なら省略し、一部だけなら失敗させる。
    - テストは名前の末尾が `_it_<乱数>` のシートを作り、終了時に削除する。強制終了で残ったものは手で削除してよい。
- 互換性: Parse JavaScript SDK を実際に接続して CRUD / ログイン / ファイルのシナリオを通す E2E。
  - `pnpm --filter @sheetdb/server run test:e2e` で単独に実行する。`pnpm test` にも含まれる（`packages/server/src/parse-sdk.e2e.test.ts`）。サーバーは起動せず、npm の `parse`（Node.js 用）が使う `fetch` を、同じプロセスのアプリに渡す（`packages/server/test/parse-sdk.ts`）。D1 と Durable Object はテスト用の実物、スプレッドシートとファイルストレージはメモリ上の代役を使うため、Google やストレージの資格情報は要らない。実際のスプレッドシートとの接続は、上の統合テストの範囲とする。

### 9.1 S3 互換ストレージの結合テスト

**MinIO（ローカル）**: コミュニティ版の MinIO はソースだけの配布になり、Docker Hub の `minio/minio` と `minio/mc` は取得できない（2026-12-31 時点）。公式のソースからイメージを作る。

```bash
docker build -t sheetdb-minio - <<'EOF'
FROM golang:1.26 AS build
ENV CGO_ENABLED=0
RUN go install github.com/minio/minio@RELEASE.2025-10-15T17-29-55Z
RUN go install github.com/minio/mc@RELEASE.2025-08-13T08-35-41Z
FROM alpine
COPY --from=build /go/bin/ /usr/local/bin/
EOF

export S3_TEST_ENDPOINT=http://127.0.0.1:9000
export S3_TEST_BUCKET=sheetdb-test
export S3_TEST_REGION=us-east-1
export S3_TEST_ACCESS_KEY_ID=sheetdb-test
export S3_TEST_SECRET_ACCESS_KEY="$(openssl rand -hex 16)"
unset S3_TEST_PUBLIC_BASE_URL

docker run -d --rm --name sheetdb-minio -p 127.0.0.1:9000:9000 \
  -e MINIO_ROOT_USER="$S3_TEST_ACCESS_KEY_ID" \
  -e MINIO_ROOT_PASSWORD="$S3_TEST_SECRET_ACCESS_KEY" \
  sheetdb-minio minio server /data

# 起動を待ち、匿名で読めるバケットを作る
docker exec sheetdb-minio sh -c '
  until mc alias set local http://127.0.0.1:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD"; do sleep 1; done
  mc mb local/sheetdb-test && mc anonymous set download local/sheetdb-test'

pnpm --filter @sheetdb/server exec vitest run \
  src/storage/s3.integration.test.ts --coverage.enabled=false

docker stop sheetdb-minio
```

- `S3_TEST_PUBLIC_BASE_URL` は指定しない。配信 URL はパス形式の `{endpoint}/{bucket}/{key}` になる。
- 長さの不一致を確かめるテストでは、成功しても workerd が `uncaught exception` を標準エラーに出す。
- `S3_TEST_ENDPOINT` を外すとテストはスキップされる。通常のテストに戻るときは `unset S3_TEST_ENDPOINT` を実行する。

**AWS S3（ローカルのエミュレーター）**: 実際の AWS アカウントは使わず、S3 API を実装した [CloudServer](https://github.com/scality/cloudserver) で確かめる。

```bash
export S3_TEST_ENDPOINT=http://127.0.0.1:8000
export S3_TEST_BUCKET=sheetdb-test
export S3_TEST_REGION=us-east-1
export S3_TEST_ACCESS_KEY_ID=sheetdb-test
export S3_TEST_SECRET_ACCESS_KEY="$(openssl rand -hex 16)"
unset S3_TEST_PUBLIC_BASE_URL

docker run -d --rm --name sheetdb-cloudserver --platform linux/amd64 \
  -p 127.0.0.1:8000:8000 -e S3BACKEND=mem \
  -e SCALITY_ACCESS_KEY_ID="$S3_TEST_ACCESS_KEY_ID" \
  -e SCALITY_SECRET_ACCESS_KEY="$S3_TEST_SECRET_ACCESS_KEY" \
  ghcr.io/scality/cloudserver:9.6.13

# 起動を待ち、匿名で読めるバケットを作る
docker exec -i sheetdb-cloudserver node - <<'EOF'
const { S3Client, CreateBucketCommand, PutBucketPolicyCommand } = require("@aws-sdk/client-s3");
const s3 = new S3Client({
  endpoint: "http://127.0.0.1:8000",
  region: "us-east-1",
  forcePathStyle: true,
  maxAttempts: 10,
  credentials: {
    accessKeyId: process.env.SCALITY_ACCESS_KEY_ID,
    secretAccessKey: process.env.SCALITY_SECRET_ACCESS_KEY,
  },
});
const Bucket = "sheetdb-test";
const Policy = JSON.stringify({
  Version: "2012-10-17",
  Statement: [
    { Effect: "Allow", Principal: "*", Action: "s3:GetObject", Resource: `arn:aws:s3:::${Bucket}/*` },
  ],
});
(async () => {
  while (!(await fetch("http://127.0.0.1:8000").catch(() => null))) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  await s3.send(new CreateBucketCommand({ Bucket }));
  await s3.send(new PutBucketPolicyCommand({ Bucket, Policy }));
})();
EOF

pnpm --filter @sheetdb/server exec vitest run \
  src/storage/s3.integration.test.ts --coverage.enabled=false

docker stop sheetdb-cloudserver
```

- イメージは amd64 だけで配布されている。arm64 では Docker の amd64 エミュレーションを有効にするか、公式リポジトリの `Dockerfile` からビルドしたイメージを使い、`--platform` を外す。
- CloudServer を選んだのは、署名の検証と、バケットポリシーによる匿名の読み取りの両方に対応しているため。ほかの候補では 5 件すべてを通せなかった（2026-12-31 に確認）。
  - LocalStack: `2026.12.2` は認証トークンが無いと起動しない。トークンの要らない `4.14.0` は署名を検証せず、誤った鍵でも保存できてしまう。
  - moto `5.2.7`: 署名の検証を有効にすると、匿名の GET が 500 になる。
- エミュレーターでの成功は、実際の AWS S3 での動作を保証しない。

**R2**: リポジトリのシークレットを登録し、ワークフロー `.github/workflows/s3-integration.yml` を手動で実行する。Actions の画面から実行するか、`gh workflow run s3-integration.yml -f target=r2` を使う。

| シークレット | 値 |
|---|---|
| `R2_TEST_ENDPOINT` | `https://<account>.r2.cloudflarestorage.com`（バケット名は含めない） |
| `R2_TEST_BUCKET` | 匿名で読めるテスト専用のバケット |
| `R2_TEST_REGION` | `auto` |
| `R2_TEST_ACCESS_KEY_ID` | テスト専用バケットだけに「オブジェクトの読み取りと書き込み」を許可した R2 API トークンの値 |
| `R2_TEST_SECRET_ACCESS_KEY` | 同上 |
| `R2_TEST_PUBLIC_BASE_URL` | 配信 URL のベース（カスタムドメインか `r2.dev` の URL） |

シークレットが 1 つでも空なら、テストの前に、足りない名前を表示して失敗する。

## 10. ログ

サーバーのログは `packages/server/src/log/` のロガーだけで出力し、`console` を直接使わない。1 件を 1 行の JSON とし、レベルに応じて `console.log`（`debug` / `info`）、`console.warn`、`console.error` に出す。同じ内容を D1 の `logs` に保存し、`GET /scriptlog` で読む（§10.5）。Workers Logs（`wrangler.toml` の `[observability]`）は使わない（要件 §12 #17）。動作中の `console` の出力は `wrangler tail` で見られる。

### 10.1 項目

| 項目 | 必須 | 内容 |
|---|---|---|
| `level` | ○ | `debug` / `info` / `warn` / `error` |
| `event` | ○ | イベント名（§10.2） |
| `ts` | ○ | 出力した日時（ISO 8601） |
| `requestId` | | 要求 ID。定期処理のログには無い |
| `className` / `sheetName` | | 対象のクラス名 / シート名 |
| `job` | | 定期処理の名前（`prefetch_caches` / `purge_sessions` / `purge_email_tokens` / `purge_logs`） |
| `durationMs` | | 処理時間（ミリ秒） |
| `errorName` | | 例外のコンストラクター名。`Error` 以外が投げられた場合は型名 |
| `errorKind` | | 外部サービスの呼び出しに失敗した原因の分類（§10.4） |
| `errorCode` | | `SheetsApiError` などの自前の例外が持つ固定の分類（例: `permission_denied`）、またはメール送信基盤のエラーコード |
| `status` | | 外部サービスが返した HTTP ステータス |
| `reason` | | Google が返したエラーコード（例: `rateLimitExceeded`、`invalid_grant`） |
| `code` / `message` | | `ParseError` のコードと、秘匿情報を含めないと定めた例外のメッセージ（§10.3） |

- 要求 ID は `cf-ray` ヘッダーの値とし、無いか形式が不正なら UUID を生成する。すべての応答に `X-Request-Id` ヘッダーとして付け、応答の本文は変えない。応答後の処理（`waitUntil`）、バッチの各要素、`SheetWriter`（§5.3）のログにも、元の要求と同じ値が付く。
- 出力するのは設定 `log_level`（§8.3）以上のレベルだけとする。値は isolate ごとに 60 秒使い回すため、変更の反映には最長 60 秒かかる。D1 を読めない場合と値が不正な場合は、要求を失敗させずに `info` とする（§8.3 の「不正な値はエラーにする」の例外）。

### 10.2 イベント

| `event` | レベル | 内容 |
|---|---|---|
| `internal_error` | error | 内部エラー（コード 1）として応答した例外のうち、次の 3 つ以外 |
| `sheets_api_error` | error | 同上。Sheets API の失敗 |
| `google_auth_error` | error | 同上。アクセストークンの取得の失敗 |
| `storage_error` | error | 同上。ファイルストレージの失敗（設定の不足を含む） |
| `cache_refresh_failed` | error | キャッシュの再取得の失敗（§5.2） |
| `cache_write_failed` | error | 書き込んだ行をキャッシュに反映できない（§5.3） |
| `email_send_failed` | error | 応答後のメール送信の失敗。設定の不足を含む（§6.3） |
| `email_delivery_disabled` | warn | `EMAIL` バインディングが無く、メールを配送しない（§6.3） |
| `file_upload_failed` | error | ファイルの保存か `_Files` への記録の失敗（130） |
| `file_cleanup_failed` | error | 保存に失敗したファイルや行の後始末の失敗。不要なファイルか行が残りうる |
| `file_delete_failed` | error | ファイルの削除の失敗（153） |
| `batch_element_failed` | error | バッチの要素の応答を解釈できない（§4.2） |
| `scheduled_job_failed` | error | 定期処理の失敗（§5.2） |
| `log_write_failed` | error | ログを D1 に保存できない。`console` にだけ出す（§10.5） |
| `log_purge_failed` | error | ログの保存に合わせた、古いログの削除の失敗。`console` にだけ出す（§10.5） |

`SheetWriter` の内部エラーは、原因が Durable Object のログに、応答したことが Worker の `internal_error` に、同じ `requestId` で残る。

### 10.3 秘匿情報のマスク

- キー名から大文字小文字と記号の違いを除き、`token` `secret` `password` `authorization` を含むか、`key` か `keyid` で終わる項目の値を `"[REDACTED]"` にする。`accessToken` や `X-Parse-Master-Key` のように語が付いたものと、入れ子の中も対象とする。
- 文字列の中の URL は、クエリ文字列とフラグメントを落とす。
- 例外の `name`、`message`、`stack`、`cause` は出さず、コンストラクター名だけを出す。`message` を出すのは、秘匿情報を含めないと定めた `ParseError`（コード 1 を除く）、`ConfigError`、`EmailDisabledError`、`GoogleAuthError`、`SheetsApiError`、`StorageError` に限る。
- 外部サービスの応答本文は出さない。Google のエラーコードは、英字と `_` だけの 64 文字以内のものに限って `reason` に出す。

### 10.4 外部サービスのエラーの分類

`packages/server/src/google/error-kind.ts` で分類し、`errorKind` に出す。応答は分類によらずコード 1（ファイルの保存と削除は 130 / 153）のまま変えない。

| `errorKind` | 条件 | 主な原因 |
|---|---|---|
| `auth` | 401、クォータ以外の 403、リフレッシュトークン・認可コード・クライアント情報の拒否（`invalid_grant` など） | 認可の失効、権限の不足 |
| `not_found` | 404、一覧に指定した名前のシートが無い | スプレッドシートやシートの削除 |
| `quota` | 429、`rateLimitExceeded` / `userRateLimitExceeded` / `quotaExceeded` などを理由とする 403 | クォータの超過 |
| `invalid_request` | 400 とその他の 3xx / 4xx | 範囲の誤り。値の読み取りでは、シートが無い場合も Google が 400 を返すためここに入る |
| `unavailable` | 5xx | Google や保存先の障害 |
| `network` | 応答を受け取れない | 通信エラー、タイムアウト |
| `unknown` | 上のどれでもない | 成功応答を解釈できないなど |

S3 互換ストレージの失敗も、HTTP ステータスにより同じ表で分類する。Google Drive への保存で、アクセストークンを取得できない場合も同じように分類する。ただし、Drive とトークンエンドポイントの成功応答を解釈できない場合は `unavailable` とする。

### 10.5 保存と読み取り

```sql
CREATE TABLE logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  ts         INTEGER NOT NULL,          -- Unix ミリ秒
  level      TEXT NOT NULL,
  event      TEXT NOT NULL,
  request_id TEXT,                      -- 定期処理では NULL
  fields     TEXT NOT NULL              -- その他の項目の JSON（マスク済み）
);
CREATE INDEX logs_ts ON logs (ts);
CREATE INDEX logs_level_ts ON logs (level, ts);
```

保存は `packages/server/src/log/store.ts` に集約し、次の取り決めに従う。

- **対象**: `log_level` で絞り、§10.3 のマスクを済ませて `console` に出したログのすべて。`fields` には `level` / `event` / `ts` / `requestId` を含めない。IP アドレス、ヘッダー、本文など、`console` に出していない情報は加えない。
- **書き込み**: 処理中のログはメモリにため、処理が終わってから `waitUntil` で D1 の `batch` 1 回にまとめて書く。応答は待たせない。応答後の処理（`waitUntil`）で出たログは、出た時点で追加で書く。書き込み中に増えた分は、次の 1 回にまとめる。1 文のバインド変数の上限（100 個）に収めるため、INSERT は 20 行ずつに分ける。
- **範囲**: Worker への要求、定期処理、`SheetWriter`（§5.3）のそれぞれが、自分のログを書く。これらの処理の外で出たログと、実行コンテキストの無い環境（テストなど）のログは `console` だけに出す。
- **失敗**: 応答には影響させず、再試行もしない。失った件数と例外の種類を `log_write_failed` として `console.error` にだけ出す。再帰を避けるため、ロガーは通さない。

保持期間の実施も同じファイルに集約する。Cron Trigger は既定で無効なため、無くても `log_retention_days`（§8.3）より古い行が消えるよう、ログの書き込みに合わせて削除する。

- **時機**: 書き込みの直後に、同じ `waitUntil` の中で行う。isolate ごとに、前回の削除を始めてから 60 分以上たっているときだけとする。日時はメモリに持つため、新しい isolate では最初の書き込みで 1 回行う。D1 の容量不足で書き込めないときも空きを作れるよう、書き込みに失敗しても行う。ログが書かれない間は削除もしない。
- **件数**: 古い順に、1 回につき 1000 行までとし、残りは次の機会に消す。D1 への 1 回の書き込みが大きくなりすぎないようにするため。
- **設定の読み取り**: `log_level` と同じく、isolate ごとに 60 秒使い回す（§10.1）。ただし、D1 を読めない場合と値が不正な場合は、既定値で代用せず、何も削除せずに失敗とする。
- **失敗**: 応答には影響させない。`log_purge_failed` として `console.error` にだけ出し、ロガーは通さない。次に試すのは 60 分後とする。
- **定期処理との関係**: Cron Trigger を有効にすると、`purge_logs`（§5.2）も同じ関数で削除する。こちらは間隔を問わず実行のたびに行い、行った日時は上の 60 分の判定にも使う。失敗は `scheduled_job_failed` とする。

`GET /scriptlog` は、保存したログを Parse Server と同じ形で返す。Parse Dashboard の Logs 画面が使うエンドポイントで、マスターキーが無ければ、クエリを検証する前に 403（119）とする。

| クエリ | 既定 | 内容 |
|---|---|---|
| `level` | `info` | `info` はすべて（`debug` を含む）、`error` は `warn` と `error` |
| `size` | 100 | 返す件数。1〜1000 |
| `n` | - | `size` の別名。Parse Dashboard はこちらを送る。両方あれば、Parse Server と同じく `n` を使う |
| `from` / `until` | - | この日時以降 / 以前に絞る（その日時を含む）。ISO 8601 の日時で、`Z` か時差が必須。Parse Server と違い、省略すると絞らない |
| `order` | `desc` | 日時の順。`desc`（新しい順）/ `asc` |

- 値が不正なら 107（400）とする。`size` の超過も切り詰めずに 107 とする。表に無いクエリは無視する。`from` が `until` より後なら空の配列を返す。
- 応答は配列で、各要素は `{"timestamp": <ISO 8601>, "level", "message": <イベント名>, "requestId"?, ...fields}` とする。同じ日時のログも `order` に従い、`desc` では後に保存したものを先に返す。
- `message` はイベント名に使うため、`fields` の `message`（例外のメッセージ、§10.1）は `errorMessage` として返す。

## 11. 今後の拡張候補

初期リリースには含めず、第 2 フェーズ以降で扱う。設計の論点と完了条件は各 Issue（ラベル `phase-2`）に記載し、着手するときに本書へ仕様を定める。

| 候補 | 現在の挙動 | Issue |
|---|---|---|
| Cloud Code 相当（Workers 上の保存・削除のフックと Cloud Functions） | `/functions/*` と `/jobs/*` は 119（§4.2） | [#190](https://github.com/goofmint/sheet-db/issues/190) |
| LiveQuery 相当（Durable Objects + WebSocket） | エンドポイントなし | [#191](https://github.com/goofmint/sheet-db/issues/191) |
| `Relation` 型と `$relatedTo` | `$relatedTo` は 102（§4.3）、`AddRelation` / `RemoveRelation` は `/roles` を除き 119（§4.4） | [#192](https://github.com/goofmint/sheet-db/issues/192) |
| 全文検索（`$text`） | 102（§4.3） | [#193](https://github.com/goofmint/sheet-db/issues/193) |
| Push 通知と Installations | `/push` と `/installations` は 119（§4.2） | [#194](https://github.com/goofmint/sheet-db/issues/194) |
| Auth0 以外の `authData` プロバイダー（Google / Apple / 匿名など） | `auth0` 以外は 252（§6.2） | [#199](https://github.com/goofmint/sheet-db/issues/199) |
| `sheetdb.dev` でのホステッド提供（マルチテナント化。Application ID ごとに設定を分離） | セルフホストの単一テナントのみ（§1、要件 §12 #12） | [#195](https://github.com/goofmint/sheet-db/issues/195) |

初期リリースに残る次の制約も、第 2 フェーズで扱う。

- スプレッドシートの切り替え前に始まった取得が、切り替え後に古い内容をキャッシュへ保存することがある: [#196](https://github.com/goofmint/sheet-db/issues/196)
- `/batch` の D1 クエリ数の合計が、Workers の 1 回の呼び出しあたりの上限に達する可能性がある（未検証）: [#197](https://github.com/goofmint/sheet-db/issues/197)
