# Parse からの移行ガイド

Parse Server を使っているアプリを、SheetDB につなぎ替える開発者向けのガイド。SheetDB 側の準備は [セットアップガイド](setup.md)、API の細かい仕様は [基本設計](design.md) の §4 を参照する。

SDK の動作は、JavaScript SDK（npm の `parse` 8.7.2）で確認した内容を書いている。iOS、Android などの SDK も同じ REST API を使うが、確認はしていない。

## 1. 移行できるかを確かめる

次のどれかに依存しているアプリは、そのままでは移行できない。

- **Cloud Code**、**LiveQuery**、**Push 通知**、**Relation**、**全文検索**（§5）
- **非公開のファイル**: URL を知っていれば誰でも取得できる
- **大量または高頻度の書き込み**: 書き込みのたびに Google Sheets API を呼ぶため、Google の割り当て（1 分あたりの回数）に制限される
- **複数の書き込みのトランザクション**
- **10 文字の英数字以外の `objectId`**: Parse Server の `objectIdSize` を変えている場合や、独自の ID を付けている場合。ID の付け替えが必要になる（§7）

データを自動で移すツールは無い。§7 の方法で移す。

## 2. SDK の接続先を変える

```js
import Parse from "parse";

Parse.initialize("<Application ID>");
Parse.serverURL = "https://<ホスト名>/parse";
```

- `serverURL` は、Worker の URL に `/parse` を付けたもの。
- Application ID は `sheetdb init` が表示した値を使う。
- JavaScript キーは要らない。渡しても無視される。
- REST API キーは、設定 `require_rest_api_key` を true にした場合だけ必要になる。JavaScript SDK はこのキーを送らないので、有効にするならヘッダー `X-Parse-REST-API-Key` を自分で追加する。
- マスターキーはサーバー側のコードだけで使う。違う値を送ると、権限なしのまま続行せず、403（コード 119）になる。

Application ID が変わると、SDK が端末に保存しているログイン状態は引き継がれない。Parse Server のセッショントークンも使えないため、ユーザーは再度ログインする。

## 3. そのまま使えるもの

| 機能 | 補足 |
|---|---|
| オブジェクトの作成・取得・更新・削除 | |
| 原子操作 | `increment`、`add`、`addUnique`、`remove`、`unset` |
| クエリ | 比較、`containedIn`、`containsAll`、`exists`、`matches`、`startsWith`、`or` / `and` / `nor`、`matchesQuery`、`matchesKeyInQuery`、並べ替え、`select`、`count`、`withCount`、`include` |
| 位置情報 | `GeoPoint` と、`near`、`withinKilometers`、`withinGeoBox`、`withinPolygon` など |
| ユーザー | サインアップ、ログイン、ログアウト、`become`、パスワードリセット、メール確認 |
| セッション | `Parse.Session.current()` |
| ロールと ACL | §4 の違いを参照 |
| ファイル | アップロードと、マスターキーでの削除 |
| バッチ | `saveAll`、`destroyAll`。REST API では 1 回に 50 件まで |

クエリには次の上限がある。

- `limit` は既定 100、最大 1000（設定 `query_limit_max`）。超えた値はエラーにならず、最大値に切り詰められる。
- `include` の 1 つのパスは 3 段まで。`includeAll()` は、エラーにはならないが展開しない。
- `where` の条件は合わせて 50 個まで。サブクエリは 10 個、入れ子は 2 段まで。超えると 102。

## 4. 動作の違い

### データの保存

- **1 行目がカラム名、2 行目が型と制約**: クラスはシート、オブジェクトは 3 行目以降の行になる。シートを直接編集するときは、1 行目と 2 行目を消さない。
- **削除は空欄化**: 行は詰めず、セルを空にする。API では削除済みとして扱い、もう一度削除すると 101 になる。
- **型の決まり方**: 新しいフィールドを保存すると、値から推定した型が 2 行目に書かれる。以後、違う型の値は 111 になる。`required`、`unique`、`min`、`max`、`format`、`default` をシートの 2 行目に書くと、API で検証される。違反は 142。
- **空文字列は「値なし」**: 空文字列と `null` は空のセルになり、読み出すとフィールドごと無くなる。
- **使えない型**: `Relation`。`Polygon` は通常のオブジェクトとして保存され、検索には使えない。
- **名前の制約**: クラス名は、英字で始まる英数字とアンダースコアで 100 文字以内。大文字と小文字だけが違うクラス名は使えない。
- **一意制約**: `unique` の違反は、Parse の 137 ではなく 142 になる。ユーザー名とメールアドレスの重複は、Parse と同じ 202 と 203。

### キャッシュ

API からの書き込みは、すぐに読み取りに反映される。シートを直接編集した内容は、キャッシュの期限（既定 30 分）が切れるまで反映されない。期限が切れた後の最初の読み取りは、古い内容を返すことがある。

すぐに反映するには、マスターキーを付けて `POST /parse/_sheetdb/cache/invalidate` を呼ぶ。

### ACL

- **既定では誰でも読み書きできる。** `ACL` を指定しないオブジェクトは、Parse Server と同じく public read / write になる。設定 `default_acl` で変えられる。ユーザー、ロール、ファイルの記録（`_File`）は例外で、`default_acl` は使われない。それぞれの既定は下の節を参照。
- **CLP（クラス単位の権限）は無い。** CLP で守っていたクラスは、オブジェクトごとの ACL か `default_acl` で守る。オブジェクトの作成そのものは、ACL では制限できない。
- 権限が無いオブジェクトは、単体の取得・更新・削除で 101 になる。
- SheetDB の権限は read / update / delete の 3 種類で、Parse の `write` は update と delete の両方になる。シートで片方だけを許可すると、`write` は `false` になり、`update` と `delete` が別に返る。

### ユーザー

- `email` と `authData` は、本人とマスターキーにだけ返る。マスターキー以外は、これらを検索条件にも使えない（102）。
- ユーザーの既定の ACL は、誰でも読めて、本人だけが更新・削除できる。
- パスワードを変えると、変更に使ったもの以外のセッションが無効になる。

### ロール

- クラス名は Parse と同じ `_Role`。シートの名前は `_Groups` だが、API で `_Groups` や `_Group` は使えない（103）。
- `users` と `roles` は、Relation ではなく文字列の配列で返る。`users` は objectId、`roles` は子ロールの名前。
- 継承は 1 段だけ解決する。3 段以上の階層は、必要なロールに直接ユーザーを加えて平らにする。
- ロール名は重複できず、重複は 142 になる。
- 作成には `ACL` が必須で、無ければ 142 になる。マスターキーなら省略でき、誰でも読めて、マスターキーだけが変更できるロールになる。
- ロール名を変えても、ACL に書かれた以前の名前は変わらない。

新しく作るロールでは、これまでと同じコードが動く。

```js
const acl = new Parse.ACL(Parse.User.current());
const role = new Parse.Role("editors", acl);
role.getUsers().add(user);
await role.save();
```

`role.getRoles().add(child)` で子ロールを加えるには、操作する人に `child` の読み取り権限が要る。読めないロールや存在しないロールを加えると、保存は 142 になる。

サーバーから取得したロールでは `getUsers()` が使えない。配列として操作する。

```js
const role = await new Parse.Query(Parse.Role)
  .equalTo("name", "editors")
  .first();

role.get("users"); // ["u7Hk2mQp9a", ...]
role.addUnique("users", user.id);
await role.save();
```

### ファイル

- URL はストレージを直接指す。**URL を知っていれば誰でも取得でき、ACL では守れない。** 保存名は推測できないハッシュになる。
- アップロードには、ログインかマスターキーが必要。無ければ 206。
- 1 ファイルの上限は既定 50 MB（設定 `max_file_size_bytes`）。ただし JavaScript SDK は Base64 で送るので、約 15 MB が上限になる。それより大きいファイルは、REST API にヘッダー認証でバイナリのまま送る。
- 元のファイル名、URL、サイズなどは `_Files` シートに記録され、`new Parse.Query("_File")` で読み取れる（作成・更新・削除は 119）。読めるのはアップロードした本人だけで、`default_acl` は使われない。マスターキーでアップロードした分は、マスターキーでだけ読める。
- ほかのユーザーに見せるファイルは、`File` 型のフィールドに保存する。URL は、そのオブジェクトの ACL に従って返る。
- SDK で指定したメタデータとタグは保存されない。

### スキーマ

- `Parse.Schema.all()` と `new Parse.Schema("Todo").get()` は、マスターキーで使える。`Pointer` に `targetClass` は付かず、CLP も返らない。
- API からの変更はできない（119）。シートの 1 行目と 2 行目を編集する。

### レート制限

60 秒あたり 600 リクエストを目安に制限する。ログイン中はセッションごと、それ以外は IP アドレスごとに数える。マスターキーは対象外。

超えると、HTTP 429、コード 155、`Retry-After: 60` を返す。バッチは、本体と中の各リクエストを 1 件ずつ数える。途中で上限に達すると、残りの結果だけが 155 になる。

## 5. 対応していない機能

| 機能 | SDK での例 | 結果 |
|---|---|---|
| Cloud Functions | `Parse.Cloud.run()` | 400、コード 119 |
| Cloud Jobs | `Parse.Cloud.startJob()` | 400、コード 119 |
| トリガー（`beforeSave` など） | | 動かす場所が無い |
| Push 通知 | `Parse.Push.send()` | 400、コード 119 |
| Installation | `new Parse.Installation().save()` | 400、コード 119 |
| LiveQuery | `query.subscribe()` | 接続先が無い |
| Relation の保存（ロールの `getUsers()` と `getRoles()` は例外。§4） | `object.relation("likes").add()` | 400、コード 119 |
| Relation の検索 | `relation.query()`（`$relatedTo`） | 400、コード 102 |
| 全文検索 | `query.fullText()`（`$text`） | 400、コード 102 |
| その他の検索条件 | `containedBy()`、`polygonContains()` | 400、コード 102 |
| 集計 | `query.aggregate()`、`query.distinct()` | 400、コード 119 |
| トランザクション | `saveAll(list, { transaction: true })` | 400、コード 119 |
| セッションの一覧 | `new Parse.Query("_Session")` | 400、コード 119 |
| 設定、解析 | `Parse.Config.get()`、`Parse.Analytics.track()` | 400、コード 119 |
| 別のユーザーとしてのログイン、パスワードの照合 | `Parse.User.loginAs()`、`Parse.User.verifyPassword()` | 400、コード 119 |
| 匿名ユーザー | `Parse.AnonymousUtils.logIn()` | 400、コード 252 |
| Auth0 以外の外部ログイン | `Parse.User.logInWith("facebook", …)` | 400、コード 252 |

置き換えの例:

- **`beforeSave` での検証**: 型、必須、範囲、形式の検証は、シートの 2 行目の制約で置き換える。
- **Cloud Functions**: 別の Worker やサーバーに置き、そこからマスターキーで SheetDB を呼ぶ。
- **Relation**: `Pointer` の配列か、両方への `Pointer` を持つ中間クラスに置き換える。

## 6. 認証の違い

### 外部ログインは Auth0 だけ

Google や GitHub などのログインは、Auth0 を経由する。サーバーの設定 `auth0_domain` と `auth0_client_id` が必要になる。Auth0 の SDK でログインし、受け取った ID トークンを渡す。

```js
// claims は ID トークンの内容、idToken は ID トークン（JWT）そのもの
const user = await Parse.User.logInWith("auth0", {
  authData: { id: claims.sub, id_token: idToken },
});
```

- 初めてのユーザーは自動で作られ、`username` は Auth0 の `sub` になる。
- 同じメールアドレスのユーザーが既にいても、自動では結び付けず、203 になる。
- ログイン中のユーザーに後から Auth0 を結び付けることはできない（252）。`authData` を変更できるのはマスターキーだけ。

### メール確認とパスワードリセット

`Parse.User.requestPasswordReset()` と `Parse.User.requestEmailVerification()` が使える。サーバー側で、送信元（`email_from`）と公開 URL（`public_url`）の設定が必要になる。

- リンクの有効期限は 1 時間。1 回だけ使える。
- リセットの画面は SheetDB が表示する。新しいパスワードは 8 文字以上。画面やメールの文面は変えられない。
- `requestPasswordReset()` は、該当するユーザーがいない場合や、メールを送れない場合も成功として返る。
- 設定 `verify_user_emails` を true にすると、`emailVerified` が `FALSE` のユーザーはパスワードでログインできない（205）。メールアドレス付きでサインアップしたユーザーは `FALSE` になり、直後のセッションも発行されないので、確認を促す画面を出す。
- `emailVerified` が空欄のユーザーは、確認なしでログインできる。移行するユーザーの扱いは §7 を参照。
- `verify_user_emails` が false のとき、`requestEmailVerification()` は 119 になる。

## 7. データを移す

### オブジェクト

件数が少なければ、API で作成する。マスターキーを付けると `objectId` を指定できるので、`Pointer` の参照を保てる。指定できるのは 10 文字の英数字だけで、それ以外は拒否される。また、`createdAt` と `updatedAt` は、移した日時になる。

形式に合わない `objectId` があれば、先に新旧の ID の対応表を作り、`Pointer`、ACL、ロールの `users` など、その ID を参照している値もすべて置き換える。

件数が多いか、日時も残したい場合は、シートに直接書き込む。

1. クラスごとに、移行する**すべてのフィールド**に値を入れた 1 件を API で作る。シートが作られ、1 行目にカラム名、2 行目に値から決まった型が入る。一部のオブジェクトにしか無いフィールドも含める。見出しの無い列の値は API に現れない。見出しと型を確かめたら、その 1 件は削除する。

   設定 `allow_create_sheet_via_api` を false にしていると、シートが無いクラスへの作成は 141 になる。その場合は、クラス名と同じ名前のシートを手で作る。1 行目に `objectId`、`createdAt`、`updatedAt`、ACL の 9 カラム（下の表）と、移行するすべてのフィールドの名前を書く。2 行目には、フィールドごとに `{"type":"string"}` の形で型を書く。型は `string`、`number`、`boolean`、`date`、`array`、`object`、`pointer`、`file`、`geopoint` のどれか。`objectId` から ACL までのカラムは、2 行目を空けておいてよい。

2. 3 行目以降に貼り付ける。日付や数値に自動で変換されないよう、先に文字列の列の表示形式を「書式なしテキスト」にしておく。

   | カラム | 値 |
   |---|---|
   | `objectId` | 10 文字の英数字。シート内で重複しない値 |
   | `createdAt`、`updatedAt`、`Date` 型 | `2026-12-28T01:23:45.000Z` の形の文字列 |
   | `Pointer`、`File`、`GeoPoint`、配列、オブジェクト | JSON の文字列。例: `{"__type":"Pointer","className":"Todo","objectId":"Ed1nuqPvcm"}` |
   | `_public_read` などの 3 つ | `TRUE` / `FALSE` |
   | `_users_read` などの 3 つ | objectId の JSON 配列。例: `["u7Hk2mQp9a"]` |
   | `_groups_read` などの 3 つ | ロール名の JSON 配列。例: `["editors"]` |

3. マスターキーを付けて `POST /parse/_sheetdb/cache/invalidate` を呼ぶ。

ACL のカラムが空の行は、マスターキー以外では読み書きできない。`objectId` が無い行、形式が違う行、重複した行は、API に現れない。

### ユーザーとロール

- **パスワードは引き継げない。** Parse Server のハッシュ（bcrypt）は、SheetDB の形式と違う。
- ユーザーを `_Users` に移し、`_password_hash` は空のままにする。ユーザーには、パスワードリセットで新しいパスワードを設定してもらう。メールアドレスの無いユーザーは、本人を確認してから、マスターキーでパスワードを設定する。
- **本人のものと確認できないメールアドレスは移さない。** リセットのメールは `emailVerified` の値に関係なく届くので、そのアドレスの持ち主がアカウントに入れてしまう。公開の前に `email` を空欄にし、別の方法で本人を確認した後に、マスターキーで正しいアドレスかパスワードを設定する。`verify_user_emails` が true なら、あわせて `emailVerified` も変える。`FALSE` のままだと、パスワードを設定してもログインは 205 になる。
  - 確認済みのアドレスがある場合: `email` と `emailVerified: true` を一緒に送る。
  - メールを使わない場合: `emailVerified` を空欄（API では `null`）にする。
- `verify_user_emails` を true にする場合は、`emailVerified` も移す。`FALSE` のユーザーは、確認するまでパスワードでログインできない。Auth0 に対応付けたユーザーは、`FALSE` でも Auth0 でログインできる。空欄のままだと、確認なしでログインできる。確認メールは自動では届かないので、`requestEmailVerification()` で送る。
- 外部ログインのユーザーは、次の「外部ログインのユーザー」の方法で Auth0 に対応付ける。
- `_Role` は `_Groups` に移す。`users` には objectId、`groups` には子ロールの**名前**を、JSON 配列で入れる。
- 両方のシートに貼り付けたら、もう一度 `POST /parse/_sheetdb/cache/invalidate` を呼ぶ。呼ばないと、ログインや権限の判定に古い内容が使われることがある。

### 外部ログインのユーザー

Auth0 でのログインは、`authData.auth0.id` が Auth0 の `sub` と一致するユーザーを探す。Google などの以前の `authData` は照合に使われない。そのまま移すと、`sub` が既存のユーザーの `username` と同じなら 202、Auth0 で確認済みのメールアドレスが既存のユーザーと同じなら 203 になり、どちらでもなければ別の新しいユーザーが作られる。切り替えの前に、次の手順で対応付ける。

1. 以前のプロバイダーとその ID が、Auth0 側で同じ本人のものと確認できるユーザーについて、`objectId` と `sub` の対応表を作る。メールアドレスが同じというだけで対応付けると、他人にアカウントを渡すおそれがある。
2. `_Users` の `authData` を、以前の内容の代わりに `{"auth0":{"id":"<sub>"}}` にする。`sub` はユーザーごとに重複しない値にする。API で変える場合はマスターキーが必要になる。
3. シートを直接変えた場合は、キャッシュを無効化する。

対応付けられないユーザーのうち、メールアドレスが本人のものと確認できている人には、パスワードリセットで元のアカウントに入ってもらう。確認できていない人や、メールアドレスの無い人は、`email` を空欄にして移す。別の方法で本人を確認してから、マスターキーで `authData` かパスワードを設定する。ログインした本人が自分で Auth0 を結び付けることはできない（252）。

### ファイル

元のストレージからダウンロードし、マスターキーで SheetDB にアップロードし直す。名前と URL が変わるので、応答の `name` と `url` で `File` 型のフィールドを書き換える。

## 8. 確認リスト

移行の前:

- [ ] §5 の機能を使っていない、または置き換えた
- [ ] CLP で守っていたクラスに ACL を設定した
- [ ] 非公開にすべきファイルが無い
- [ ] クラス名とフィールド名が、名前の制約に合っている
- [ ] `objectId` が 10 文字の英数字になっている、または付け替えた
- [ ] 本人のものと確認できないメールアドレスを、`_Users` に入れていない
- [ ] 外部ログインのユーザーを Auth0 の `sub` に対応付けた
- [ ] 空文字列と「値なし」を区別するコードが無い
- [ ] 取得したロールで `getUsers()` / `getRoles()` を使っていない
- [ ] ロールの階層が 1 段の継承で足りる
- [ ] エラーコード 137 を扱うコードを、142 に変えた
- [ ] 429（コード 155）を受けたら、時間をおいて再試行する

切り替えのとき:

- [ ] `serverURL` と Application ID を変えた
- [ ] マスターキーがクライアントアプリに入っていない
- [ ] 件数と、いくつかのオブジェクトの内容が移行元と一致する
- [ ] ログイン、パスワードリセット、ファイルのアップロードを試した
- [ ] ほかのユーザーのデータが読めないこと、変更できないことを確かめた
- [ ] ユーザーに、再ログインとパスワードの再設定を案内した
