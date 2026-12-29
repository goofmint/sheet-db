import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../test/temp-dir.ts";
import { readConfig, writeConfig } from "./io.ts";
import type { SheetDbConfig } from "./schema.ts";

const config: SheetDbConfig = {
  version: 1,
  projectName: "テスト",
  workerName: "test",
  settings: { storage_provider: "s3" },
  secrets: ["MASTER_KEY"],
};

describe("writeConfig / readConfig", () => {
  it("書き込んだ設定をそのまま読み込める", async () => {
    const dir = await tempDir();
    const path = join(dir, "config.json");
    await writeConfig(path, config, { overwrite: false });
    expect(await readConfig(path)).toEqual(config);
    expect(await readFile(path, "utf8")).toMatch(/\n {2}"version": 1,[^]*}\n$/);
    expect(await readdir(dir)).toEqual(["config.json"]);
  });

  it("overwrite が false なら既存のファイルを変更しない", async () => {
    const dir = await tempDir();
    const path = join(dir, "config.json");
    await writeFile(path, "original");
    await expect(
      writeConfig(path, config, { overwrite: false }),
    ).rejects.toThrow("既に存在します");
    expect(await readFile(path, "utf8")).toBe("original");
    expect(await readdir(dir)).toEqual(["config.json"]);
  });

  it("overwrite が true なら置き換える", async () => {
    const path = join(await tempDir(), "config.json");
    await writeConfig(path, config, { overwrite: false });
    const updated = { ...config, workerName: "updated" };
    await writeConfig(path, updated, { overwrite: true });
    expect(await readConfig(path)).toEqual(updated);
  });

  it("不正な設定は書き込まない", async () => {
    const dir = await tempDir();
    await expect(
      writeConfig(
        join(dir, "config.json"),
        { ...config, workerName: undefined },
        { overwrite: false },
      ),
    ).rejects.toThrow("workerName");
    expect(await readdir(dir)).toEqual([]);
  });

  it("書き込めない場所ならエラーにし、一時ファイルを残さない", async () => {
    const dir = await tempDir();
    await expect(
      writeConfig(join(dir, "missing", "config.json"), config, {
        overwrite: false,
      }),
    ).rejects.toThrow("保存できません（ENOENT）");

    // 保存先がディレクトリだと、一時ファイルの作成後に rename が失敗する
    await mkdir(join(dir, "directory", "child"), { recursive: true });
    await expect(
      writeConfig(join(dir, "directory"), config, { overwrite: true }),
    ).rejects.toThrow("保存できません");
    expect(await readdir(dir)).toEqual(["directory"]);
  });
});

describe("readConfig", () => {
  it("ファイルが無ければ undefined を返す", async () => {
    expect(await readConfig(join(await tempDir(), "none.json"))).toBe(
      undefined,
    );
  });

  it("壊れた JSON はエラーにし、内容を表示しない", async () => {
    const path = join(await tempDir(), "config.json");
    await writeFile(path, "dummy-value");
    const error = await readConfig(path).catch((e: unknown) => e);
    expect(String(error)).toContain("JSON として不正です");
    expect(String(error)).not.toContain("dummy-value");
  });

  it("スキーマに合わない内容と、読めないパスはエラーにする", async () => {
    const dir = await tempDir();
    const path = join(dir, "config.json");
    await writeFile(path, "{}");
    await expect(readConfig(path)).rejects.toThrow("内容が不正です");
    await expect(readConfig(dir)).rejects.toThrow("EISDIR");
  });
});
