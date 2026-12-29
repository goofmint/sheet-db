import { writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeWrangler, WRANGLER_TOML } from "../../test/fake-wrangler.ts";
import { setupContext } from "../../test/setup-context.ts";
import { cloudflareAccountStep } from "./cloudflare-account.ts";

const accounts = [
  { id: "id-1", name: "One" },
  { id: "id-2", name: "Two" },
];
const several = () =>
  createFakeWrangler(() => ({
    stdout: JSON.stringify({ loggedIn: true, accounts }),
  }));

beforeEach(() => void vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", undefined));
afterEach(() => void vi.unstubAllEnvs());

describe("cloudflareAccountStep", () => {
  it("アカウントが 1 つなら通す", async () => {
    await expect(
      cloudflareAccountStep.run(await setupContext()),
    ).resolves.toBeUndefined();
  });

  it("複数あって指定が無ければ、一覧を示して止まる", async () => {
    const { wrangler } = await several();
    await expect(
      cloudflareAccountStep.run(await setupContext({ wrangler })),
    ).rejects.toThrow(/CLOUDFLARE_ACCOUNT_ID[^]*id-1 {2}One\n {2}id-2 {2}Two/);
  });

  it("環境変数か wrangler.toml で指定されていれば通す", async () => {
    const { wrangler, configPath } = await several();
    const ctx = await setupContext({ wrangler });
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "id-1");
    await expect(cloudflareAccountStep.run(ctx)).resolves.toBeUndefined();

    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", undefined);
    await writeFile(configPath, `account_id = "id-2"\n${WRANGLER_TOML}`);
    await expect(cloudflareAccountStep.run(ctx)).resolves.toBeUndefined();
  });
});
