import { writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeWrangler, WRANGLER_TOML } from "../../test/fake-wrangler.ts";
import { resolveAccountId } from "./account.ts";

const one = { id: "id-1", name: "One" };
const two = { id: "id-2", name: "Two" };

beforeEach(() => void vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", undefined));
afterEach(() => void vi.unstubAllEnvs());

describe("resolveAccountId", () => {
  it("指定が無ければ、唯一のアカウントを使う", async () => {
    const { wrangler } = await createFakeWrangler();
    expect(await resolveAccountId(wrangler, [one])).toBe("id-1");
    expect(await resolveAccountId(wrangler, [one, two])).toBeUndefined();
    expect(await resolveAccountId(wrangler, [])).toBeUndefined();
  });

  it("wrangler.toml、環境変数の順に優先する", async () => {
    const { wrangler, configPath } = await createFakeWrangler();
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "env-id");
    expect(await resolveAccountId(wrangler, [one])).toBe("env-id");
    await writeFile(configPath, `account_id = "toml-id"\n${WRANGLER_TOML}`);
    expect(await resolveAccountId(wrangler, [one])).toBe("toml-id");
    await writeFile(configPath, `account_id = """x"""\n${WRANGLER_TOML}`);
    await expect(resolveAccountId(wrangler, [one])).rejects.toThrow(
      "account_id",
    );
  });
});
