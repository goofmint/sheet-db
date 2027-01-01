import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../test/temp-dir.ts";
import { CancelledError, CliError } from "../errors.ts";
import { createWrangler, findServerConfig } from "./runner.ts";

/** wrangler の代わりに実行するスクリプトを用意する。 */
async function scripted(source: string) {
  const dir = await tempDir();
  const script = join(dir, "fake.mjs");
  await writeFile(script, source);
  return { dir, wrangler: createWrangler(join(dir, "wrangler.toml"), script) };
}

describe("createWrangler", () => {
  it("引数と標準入力を渡し、出力と終了コードを返す", async () => {
    const { dir, wrangler } = await scripted(`
      import { appendFileSync, realpathSync } from "node:fs";
      let input = "";
      for await (const chunk of process.stdin) input += chunk;
      appendFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, "event\\n");
      console.log(JSON.stringify({ args: process.argv.slice(2), input, cwd: realpathSync(process.cwd()) }));
      console.error("warning");
      process.exitCode = 3;
    `);
    const result = await wrangler.run(["a", "$(b) c"], { input: "値" });
    expect(result).toMatchObject({
      exitCode: 3,
      stderr: "warning\n",
      events: "event\n",
    });
    expect(JSON.parse(result.stdout)).toMatchObject({
      args: ["a", "$(b) c"],
      input: "値",
      cwd: expect.stringContaining(dir.split("/").at(-1) ?? "") as string,
    });
  });

  it("入力を読まずに終了しても失敗せず、出力ファイルが無ければ空文字にする", async () => {
    const { wrangler } = await scripted("process.exit(0);");
    const result = await wrangler.run([], { input: "x".repeat(1_000_000) });
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "", events: "" });
  });

  it("interactive では端末を引き継ぎ、出力を取り込まない", async () => {
    const { wrangler } = await scripted("process.exit(2);");
    expect(await wrangler.run([], { interactive: true })).toMatchObject({
      exitCode: 2,
      stdout: "",
    });
  });

  it("SIGINT で終わったら中断として扱う", async () => {
    const { wrangler } = await scripted(
      'process.kill(process.pid, "SIGINT"); setTimeout(() => {}, 10_000);',
    );
    await expect(wrangler.run([])).rejects.toBeInstanceOf(CancelledError);
  });

  it("起動できなければ CliError にする", async () => {
    const wrangler = createWrangler("/nonexistent/wrangler.toml", "fake.mjs");
    await expect(wrangler.run([])).rejects.toThrow("起動できません");
  });

  it("wrangler が無ければ pnpm install を案内する", async () => {
    const dir = await tempDir();
    expect(() => createWrangler(join(dir, "wrangler.toml"))).toThrow(
      "pnpm install",
    );
  });
});

describe("findServerConfig", () => {
  /** `packages/server/wrangler.toml` を持つリポジトリを作る。 */
  async function createRepository() {
    const root = await tempDir();
    const server = join(root, "packages", "server");
    const start = join(root, "packages", "cli", "dist");
    await mkdir(server, { recursive: true });
    await mkdir(start, { recursive: true });
    const path = join(server, "wrangler.toml");
    await writeFile(path, "");
    return { start, path };
  }

  it("親ディレクトリをたどって見つける", async () => {
    const { start, path } = await createRepository();
    expect(findServerConfig(start)).toBe(path);
  });

  it("最初の場所に無ければ次の場所から探す（npx での実行）", async () => {
    const { start, path } = await createRepository();
    expect(findServerConfig(await tempDir(), start)).toBe(path);
  });

  it("両方にあれば最初の場所を優先する", async () => {
    const first = await createRepository();
    const second = await createRepository();
    expect(findServerConfig(first.start, second.start)).toBe(first.path);
  });

  it("どこにも無ければ CliError にする", async () => {
    const first = await tempDir();
    const second = await tempDir();
    expect(() => findServerConfig(first, second)).toThrow(CliError);
  });
});
