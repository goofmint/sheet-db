import { z } from "zod";
import {
  customDomainSchema,
  projectNameSchema,
  workerNameSchema,
} from "../config/schema.ts";
import { resolveAnswer } from "../prompts/resolve.ts";
import type { SetupStep } from "./step.ts";

/** プロジェクト名から Worker 名の候補を作る。使える文字が無ければ `sheetdb`。 */
export function suggestWorkerName(projectName: string): string {
  const slug = projectName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 63)
    .replace(/^-|-$/g, "");
  return slug || "sheetdb";
}

/** 空文字は「カスタムドメインを使わない」を表す。 */
const customDomainAnswerSchema = z
  .string()
  .trim()
  .transform((value) => value || undefined)
  .pipe(customDomainSchema.optional());

/** プロジェクト名・Worker 名・カスタムドメインを決める。 */
export const projectStep: SetupStep = {
  id: "project",
  async run(ctx) {
    const { config, prompter } = ctx;

    const currentName = config.projectName;
    config.projectName = await resolveAnswer(ctx, {
      id: "projectName",
      schema: projectNameSchema,
      ...(currentName === undefined ? {} : { initialValue: currentName }),
      ask: (validate) =>
        prompter.text({
          message: "プロジェクト名",
          ...(currentName === undefined ? {} : { initialValue: currentName }),
          validate,
        }),
    });

    const currentWorkerName = config.workerName;
    const workerName =
      config.workerName ?? suggestWorkerName(config.projectName);
    config.workerName = await resolveAnswer(ctx, {
      id: "workerName",
      schema: workerNameSchema,
      initialValue: workerName,
      ask: (validate) =>
        prompter.text({
          message: "Worker 名",
          initialValue: workerName,
          validate,
        }),
    });

    if (
      currentWorkerName !== undefined &&
      currentWorkerName !== config.workerName
    ) {
      // 別の Worker になるため、前の Worker の D1 と Secret の登録状況は引き継がない
      if (config.d1DatabaseId !== undefined) {
        prompter.info(
          `Worker 名が変わったため、新しい D1 データベースを作成します。前の Worker（${currentWorkerName}）と D1（${config.d1DatabaseId}）は削除されません。`,
        );
      }
      delete config.d1DatabaseId;
      delete config.endpoint;
      config.secrets = [];
    }

    const currentDomain = config.customDomain ?? "";
    const customDomain = await resolveAnswer(ctx, {
      id: "customDomain",
      schema: customDomainAnswerSchema,
      initialValue: currentDomain,
      ask: (validate) =>
        prompter.text({
          message: "カスタムドメイン（任意。使わない場合は空のまま Enter）",
          initialValue: currentDomain,
          validate,
        }),
    });
    if (customDomain === undefined) {
      delete config.customDomain;
    } else {
      config.customDomain = customDomain;
    }
  },
};
