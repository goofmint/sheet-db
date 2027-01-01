import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DATABASE_ID } from "../../test/fake-wrangler.ts";
import { tempDir } from "../../test/temp-dir.ts";
import { readDeployTarget } from "./deploy-target.ts";

const base = {
  version: 1,
  projectName: "My App",
  workerName: "my-app",
  settings: {},
  secrets: [],
};

async function setup(
  config: object | undefined,
  databaseId = DATABASE_ID,
): Promise<[string, string]> {
  const directory = await tempDir();
  const configPath = join(directory, "sheetdb.config.json");
  const wranglerPath = join(directory, "wrangler.toml");
  if (config !== undefined) {
    await writeFile(configPath, JSON.stringify(config));
  }
  await writeFile(
    wranglerPath,
    `[[d1_databases]]\nbinding = "DB"\ndatabase_id = "${databaseId}"\n`,
  );
  return [configPath, wranglerPath];
}

describe("readDeployTarget", () => {
  it("Worker 名とカスタムドメインを返す", async () => {
    const paths = await setup({
      ...base,
      d1DatabaseId: DATABASE_ID,
      customDomain: "api.example.com",
    });
    await expect(readDeployTarget(...paths)).resolves.toEqual({
      workerName: "my-app",
      customDomain: "api.example.com",
    });
  });

  it("カスタムドメインは無くてもよく、ID の大文字と小文字は区別しない", async () => {
    const d1DatabaseId = "abcdefab-cdef-4abc-8def-abcdefabcdef";
    const paths = await setup(
      { ...base, d1DatabaseId },
      d1DatabaseId.toUpperCase(),
    );
    const target = await readDeployTarget(...paths);
    expect(target.workerName).toBe("my-app");
    expect(target.customDomain).toBeUndefined();
  });

  it("設定ファイルが無ければエラーにする", async () => {
    await expect(readDeployTarget(...(await setup(undefined)))).rejects.toThrow(
      "設定ファイルがありません",
    );
  });

  it("d1DatabaseId が無ければエラーにする", async () => {
    await expect(readDeployTarget(...(await setup(base)))).rejects.toThrow(
      "d1DatabaseId がありません",
    );
  });

  it("wrangler.toml の database_id と違えばエラーにする", async () => {
    const paths = await setup(
      { ...base, d1DatabaseId: DATABASE_ID },
      "00000000-0000-0000-0000-000000000000",
    );
    await expect(readDeployTarget(...paths)).rejects.toThrow("一致しません");
  });
});
