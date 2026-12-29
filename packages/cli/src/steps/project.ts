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

    const workerName =
      config.workerName ?? suggestWorkerName(config.projectName);
    const previousWorker = config.workerName;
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

    // Secret は Worker ごとに登録されるため、別の Worker では未登録に戻す
    if (previousWorker !== undefined && previousWorker !== config.workerName) {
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
