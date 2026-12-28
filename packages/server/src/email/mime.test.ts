import { describe, expect, it } from "vitest";
import { buildMimeMessage } from "./mime.ts";

const base = {
  from: { address: "noreply@example.com" },
  message: {
    to: "user@example.net",
    subject: "Hello",
    text: "text body",
    html: "<p>html body</p>",
  },
  date: new Date("2026-12-28T01:02:03Z"),
  random: (length: number) => new Uint8Array(length).fill(0xab),
};
const ID = "ab".repeat(16);

const decode = (value: string) =>
  new TextDecoder().decode(
    Uint8Array.from(atob(value), (c) => c.charCodeAt(0)),
  );

/** ヘッダーの折り返しを戻し、encoded-word を復号して返す。 */
function header(raw: string, name: string): string {
  const head = raw.slice(0, raw.indexOf("\r\n\r\n"));
  const line = head
    .replaceAll("\r\n ", " ")
    .split("\r\n")
    .find((l) => l.startsWith(`${name}: `));
  return (line ?? "")
    .slice(name.length + 2)
    .replaceAll("?= =?", "?==?")
    .replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, b64: string) => decode(b64));
}

const withSubject = (subject: string) =>
  buildMimeMessage({ ...base, message: { ...base.message, subject } });
const withName = (name: string) =>
  buildMimeMessage({ ...base, from: { ...base.from, name } });

describe("buildMimeMessage", () => {
  it("multipart/alternative のメッセージを組み立てる", () => {
    expect(buildMimeMessage(base).split("\r\n")).toEqual([
      "From: noreply@example.com",
      "To: user@example.net",
      "Subject: Hello",
      "Date: Mon, 28 Dec 2026 01:02:03 +0000",
      `Message-ID: <${ID}@example.com>`,
      "MIME-Version: 1.0",
      "Content-Type: multipart/alternative;",
      ` boundary="=_${ID}"`,
      "",
      `--=_${ID}`,
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      btoa("text body"),
      `--=_${ID}`,
      "Content-Type: text/html; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      btoa("<p>html body</p>"),
      `--=_${ID}--`,
      "",
    ]);
  });

  it("Message-ID と境界文字列は送信のたびに変わる", () => {
    const { from, message, date } = base;
    const build = () => buildMimeMessage({ from, message, date });
    expect(build()).not.toBe(build());
  });

  it("本文を UTF-8 の Base64 にし、76 文字で折り返して改行を CRLF に揃える", () => {
    const text = `${"日本語の本文😀".repeat(20)}\nb\r\nc\rd`;
    const raw = buildMimeMessage({
      ...base,
      message: { ...base.message, text, html: "" },
    });
    const body = raw.split(`--=_${ID}`)[1]?.split("\r\n\r\n")[1] ?? "";

    expect(decode(body.replaceAll("\r\n", ""))).toBe(
      `${"日本語の本文😀".repeat(20)}\r\nb\r\nc\r\nd`,
    );
    for (const line of raw.split("\r\n")) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
  });

  it.each([
    "パスワードの再設定",
    "😀".repeat(40),
    `SheetDB: ${"確認メール".repeat(20)}`,
    "a".repeat(200),
    "=?UTF-8?B?QQ==?=",
    " 前後の空白 ",
    " ascii ",
  ])("件名 %j を encoded-word にして復元できる", (subject) => {
    const raw = withSubject(subject);

    expect(raw).toContain("Subject: =?UTF-8?B?");
    expect(raw).toMatch(/^[\r\n -~]*$/);
    expect(header(raw, "Subject")).toBe(subject);
    for (const line of raw.split("\r\n")) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
  });

  it("ASCII の表示名は引用符で囲んでエスケープする", () => {
    expect(header(withName('My "App" \\ Inc.'), "From")).toBe(
      '"My \\"App\\" \\\\ Inc." <noreply@example.com>',
    );
  });

  it("非 ASCII や長い表示名は encoded-word にする", () => {
    for (const name of ["シートDB", "a".repeat(100)]) {
      const raw = withName(name);
      expect(raw).toContain("From: =?UTF-8?B?");
      expect(header(raw, "From")).toBe(`${name} <noreply@example.com>`);
    }
  });

  it("空の表示名は省略する", () => {
    expect(header(withName(""), "From")).toBe("noreply@example.com");
  });

  it.each(["a\r\nBcc: x@example.org", "a\nb", "a\rb", "a\u0000b", "a\u0085b"])(
    "制御文字を含む件名・表示名 %j を拒否する",
    (value) => {
      expect(() => withSubject(value)).toThrow();
      expect(() => withName(value)).toThrow();
    },
  );

  it.each([
    "",
    "invalid",
    "a@example.com, b@example.com",
    "Name <a@example.com>",
    "a@example.com\r\nBcc: b@example.com",
    "a@example.com\n",
  ])("不正なアドレス %j を拒否する", (address) => {
    expect(() =>
      buildMimeMessage({ ...base, message: { ...base.message, to: address } }),
    ).toThrow();
    expect(() => buildMimeMessage({ ...base, from: { address } })).toThrow();
  });
});
