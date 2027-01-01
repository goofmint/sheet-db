import type { ConfigDraft } from "../config/schema.ts";
import type { Host } from "../host.ts";
import type { Answers } from "../options.ts";
import type { Prompter } from "../prompts/prompter.ts";
import type { Wrangler } from "../wrangler/runner.ts";

/** セットアップの各ステップに渡す共有の状態。 */
export interface SetupContext {
  /** false なら `--yes` による非対話モード。質問してはならない。 */
  readonly interactive: boolean;
  /** コマンドを実行した場所。 */
  readonly cwd: string;
  readonly prompter: Prompter;
  /**
   * フラグ・環境変数で渡された回答。`resolveAnswer` 経由で使う。
   * Workers Secret の値は、集めたステップが Secret 名をキーにして入れ
   * （例: `answers.GOOGLE_CLIENT_SECRET`）、デプロイのステップが登録する。
   */
  readonly answers: Answers;
  /** 保存する設定。ステップが直接書き換える。秘匿情報の値は入れない。 */
  readonly config: ConfigDraft;
  readonly wrangler: Wrangler;
  readonly host: Host;
  /**
   * 現時点の設定を保存する。全ステップの完了後には自動で保存されるので、
   * 外部にリソースを作った直後など、途中で失敗しても残したいときに呼ぶ。
   * 必須項目がそろう `project` ステップより後でのみ呼べる。
   */
  readonly saveConfig: () => Promise<void>;
}

/** セットアップの 1 ステップ。 */
export interface SetupStep {
  readonly id: string;
  run(ctx: SetupContext): Promise<void>;
}

/** ステップを配列の順に 1 つずつ実行する。失敗したらそこで止まる。 */
export async function runSteps(
  steps: readonly SetupStep[],
  ctx: SetupContext,
): Promise<void> {
  for (const step of steps) {
    await step.run(ctx);
  }
}
