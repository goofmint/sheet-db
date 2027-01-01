import { cloudflareAccountStep } from "./cloudflare-account.ts";
import { deployStep } from "./deploy.ts";
import { githubActionsStep } from "./github-actions.ts";
import { googleOAuthStep } from "./google-oauth.ts";
import { projectStep } from "./project.ts";
import { setupBrowserStep } from "./setup-browser.ts";
import { settingsStep } from "./settings.ts";
import type { SetupStep } from "./step.ts";
import { storageStep } from "./storage.ts";

export { runSteps, type SetupContext, type SetupStep } from "./step.ts";

/** `sheetdb init` が実行するステップ。並び順は設計 §8.1 に従う。 */
export const SETUP_STEPS: readonly SetupStep[] = [
  cloudflareAccountStep,
  projectStep,
  storageStep,
  googleOAuthStep,
  settingsStep,
  deployStep,
  setupBrowserStep,
  githubActionsStep,
];
