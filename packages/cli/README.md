# sheetdb

[SheetDB](https://github.com/goofmint/sheet-db) を Cloudflare にデプロイするセットアップ用の CLI です。SheetDB は、Google スプレッドシートをデータの保存先にする、Parse SDK 互換の BaaS です。

Node.js 24 以上と pnpm、Cloudflare アカウント、Google Cloud のプロジェクトが必要です。Worker 本体はこのパッケージに含まれないため、リポジトリを取得し、その中で実行します。

```bash
git clone https://github.com/goofmint/sheet-db.git
cd sheet-db
pnpm install --frozen-lockfile
pnpm --filter @sheetdb/server exec wrangler login

npx sheetdb@latest init
```

オプションの一覧は `npx sheetdb@latest --help` で確認できます。

- 準備から Google 連携まで: [セットアップガイド](https://github.com/goofmint/sheet-db/blob/main/docs/setup.md)
- SheetDB の概要: [README](https://github.com/goofmint/sheet-db#readme)

ライセンスは MIT です。
