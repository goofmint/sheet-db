import { html } from "hono/html";

/** 差し込む値は `html` がエスケープする。 */
export const page = (title: string, body: unknown) =>
  html`<!doctype html>
    <html lang="ja">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title}</title>
      </head>
      <body>
        <h1>${title}</h1>
        ${body}
      </body>
    </html>`;

export const messagePage = (title: string, message: string) =>
  page(title, html`<p>${message}</p>`);

const PAGE_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "Cache-Control": "no-store",
  // トークンを含む URL を外部に送らない
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

/** トークンを扱うページに共通のレスポンスヘッダーを付ける。 */
export function setPageHeaders(c: {
  header(name: string, value: string): void;
}): void {
  for (const [name, value] of Object.entries(PAGE_HEADERS)) {
    c.header(name, value);
  }
}
