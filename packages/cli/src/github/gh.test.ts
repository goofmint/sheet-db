import { describe, expect, it } from "vitest";
import { createFakeHost } from "../../test/fake-host.ts";
import {
  findGitHubRemotes,
  isGhReady,
  manualCommands,
  parseRepository,
  setActionsSecret,
} from "./gh.ts";

type Handler = Parameters<typeof createFakeHost>[2];
const fake = (handler?: Handler) => createFakeHost([], true, handler);

describe("isGhReady", () => {
  it("github.com にログイン済みのときだけ true", async () => {
    const { host, commands } = fake(() => ({}));
    expect(await isGhReady(host, "/work")).toBe(true);
    expect(commands).toEqual([
      {
        command: "gh auth status --active --hostname github.com",
        options: { cwd: "/work" },
      },
    ]);
    expect(await isGhReady(fake(() => ({ exitCode: 1 })).host, "/")).toBe(
      false,
    );
    expect(await isGhReady(fake().host, "/")).toBe(false);
  });
});

describe("parseRepository", () => {
  it.each([
    ["https://github.com/owner/repo.git", "owner/repo"],
    ["https://github.com/owner/my.repo/", "owner/my.repo"],
    ["https://user:dummy@github.com/owner/repo", "owner/repo"],
    ["git@github.com:owner/repo.git", "owner/repo"],
    ["ssh://git@github.com/owner/repo.git", "owner/repo"],
    ["ssh://git@ssh.github.com:443/owner/repo.git", "owner/repo"],
    ["https://gitlab.com/owner/repo.git", undefined],
    ["https://github.com.example.com/owner/repo", undefined],
    ["https://example.com/github.com/owner/repo", undefined],
    ["https://github.com/owner", undefined],
    ["../repo", undefined],
  ])("%s → %s", (url, expected) => {
    expect(parseRepository(url)).toBe(expected);
  });
});

describe("findGitHubRemotes", () => {
  it("push 先の GitHub リポジトリを、origin を先頭にして重複なく返す", async () => {
    const stdout = [
      "backup\tgit@github.com:me/fork.git (fetch)",
      "backup\tgit@github.com:me/fork.git (push)",
      "gitlab\thttps://gitlab.com/me/repo.git (push)",
      "upstream\thttps://github.com/org/repo.git (fetch)",
      "upstream\tno_push (push)",
      "origin\thttps://github.com/org/repo.git (fetch)",
      "origin\thttps://github.com/me/fork.git (push)",
      "other\thttps://github.com/me/other.git (push)",
      "",
    ].join("\n");
    expect(await findGitHubRemotes(fake(() => ({ stdout })).host, "/")).toEqual(
      [
        { name: "origin", repository: "me/fork" },
        { name: "other", repository: "me/other" },
      ],
    );
  });

  it("git が無いか、リポジトリでなければ空にする", async () => {
    expect(await findGitHubRemotes(fake().host, "/")).toEqual([]);
    expect(
      await findGitHubRemotes(fake(() => ({ exitCode: 128 })).host, "/"),
    ).toEqual([]);
  });
});

describe("setActionsSecret", () => {
  const target = { cwd: "/work", repository: "me/app" };

  it("値を標準入力で渡す", async () => {
    const { host, commands } = fake(() => ({}));
    await setActionsSecret(host, target, "CLOUDFLARE_API_TOKEN", "dummy");
    expect(commands).toEqual([
      {
        command: "gh secret set CLOUDFLARE_API_TOKEN --repo github.com/me/app",
        options: { cwd: "/work", input: "dummy" },
      },
    ]);
  });

  it("失敗したら、値を伏せた理由を付けてエラーにする", async () => {
    const failed = fake(() => ({ exitCode: 1, stderr: "HTTP 403: dummy" }));
    await expect(
      setActionsSecret(failed.host, target, "CLOUDFLARE_API_TOKEN", "dummy"),
    ).rejects.toThrow(
      /CLOUDFLARE_API_TOKEN を登録できません。\nHTTP 403: \*\*\*$/,
    );
    await expect(
      setActionsSecret(fake().host, target, "CLOUDFLARE_API_TOKEN", "dummy"),
    ).rejects.toThrow(/登録できません。$/);
  });
});

it("manualCommands はリポジトリが分からなければ書き方だけを示す", () => {
  expect(manualCommands("me/app")).toContain(
    "gh secret set CLOUDFLARE_API_TOKEN --repo github.com/me/app",
  );
  expect(manualCommands()).toContain("--repo github.com/<owner>/<repo>");
});
