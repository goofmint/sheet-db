import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// D1 の状態はテストファイルごとに分離される。適用済みのマイグレーションは飛ばされる。
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
