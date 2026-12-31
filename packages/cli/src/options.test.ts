import { expect, it } from "vitest";
import { answerFlags, collectAnswers } from "./options.ts";

it("フラグを環境変数より優先し、空の環境変数は無視する", () => {
  expect(
    collectAnswers(
      { "project-name": "flag", "custom-domain": "", yes: true },
      {
        SHEETDB_PROJECT_NAME: "env",
        SHEETDB_WORKER_NAME: "worker",
        SHEETDB_CUSTOM_DOMAIN: "env.example.com",
        SHEETDB_STORAGE_PROVIDER: "",
      },
    ),
  ).toEqual({ projectName: "flag", workerName: "worker", customDomain: "" });
});

it("秘匿情報は環境変数だけで受け付ける", () => {
  expect(answerFlags()).not.toHaveProperty("google-client-secret");
  expect(
    collectAnswers(
      { "google-client-secret": "flag" },
      { SHEETDB_GOOGLE_CLIENT_SECRET: "env" },
    ),
  ).toEqual({ GOOGLE_CLIENT_SECRET: "env" });
});
