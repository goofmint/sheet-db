import { html, raw } from "hono/html";
import { page } from "../utils/html-page.ts";

export type PickerTarget = "spreadsheet" | "folder";

export interface PickerPageOptions {
  target: PickerTarget;
  /** セットアップトークン。選択結果の送信に付ける。 */
  token: string;
  /** スコープ `drive.file` の短命なアクセストークン */
  accessToken: string;
  /** Google Cloud のプロジェクト番号。選んだファイルへの権限がこのアプリに付く。 */
  appId?: string | undefined;
  /** 設定 `google_api_key` */
  developerKey?: string | undefined;
  /** インラインスクリプトを許可する CSP の nonce */
  nonce: string;
}

const TARGETS = {
  spreadsheet: {
    title: "スプレッドシートの選択",
    description: "データを保存するスプレッドシートを選んでください。",
    button: "スプレッドシートを選ぶ",
    field: "spreadsheetId",
  },
  folder: {
    title: "保存先フォルダの選択",
    description:
      "アップロードされたファイルを保存する Google Drive のフォルダを選んでください。",
    button: "フォルダを選ぶ",
    field: "folderId",
  },
} as const satisfies Record<PickerTarget, Record<string, string>>;

/** 値はすべて `#picker-config` の JSON から受け取り、スクリプトには埋め込まない。 */
const SCRIPT = `(() => {
  const config = JSON.parse(document.getElementById("picker-config").textContent);
  const button = document.getElementById("pick");
  const status = document.getElementById("status");
  const form = document.getElementById("selection");
  const fail = () => {
    status.textContent = "Google Picker を読み込めませんでした。広告ブロックなどの拡張機能を無効にして、ページを再読み込みしてください。";
  };
  const open = () => {
    const picker = google.picker;
    const folder = config.target === "folder";
    const view = new picker.DocsView(folder ? picker.ViewId.FOLDERS : picker.ViewId.SPREADSHEETS)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(folder)
      .setMimeTypes(folder ? "application/vnd.google-apps.folder" : "application/vnd.google-apps.spreadsheet");
    const builder = new picker.PickerBuilder()
      .addView(view)
      .setOAuthToken(config.accessToken)
      .setOrigin(location.origin)
      .setLocale("ja")
      .setCallback((data) => {
        if (data[picker.Response.ACTION] !== picker.Action.PICKED) return;
        form.elements.namedItem(config.field).value =
          data[picker.Response.DOCUMENTS][0][picker.Document.ID];
        button.disabled = true;
        status.textContent = "保存しています…";
        form.submit();
      });
    if (config.appId) builder.setAppId(config.appId);
    if (config.developerKey) builder.setDeveloperKey(config.developerKey);
    builder.build().setVisible(true);
  };
  if (typeof gapi === "undefined") return fail();
  gapi.load("picker", {
    callback: () => {
      status.textContent = "";
      button.disabled = false;
      button.addEventListener("click", open);
      open();
    },
    onerror: fail,
  });
})();`;

/** Picker が読み込む Google のスクリプトと画面だけを許可する。 */
export const pickerContentSecurityPolicy = (nonce: string) =>
  [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' https://apis.google.com https://www.gstatic.com`,
    // Picker がスタイルを直接埋め込む
    "style-src 'unsafe-inline' https://www.gstatic.com https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src data: https://*.gstatic.com https://*.googleusercontent.com",
    "connect-src https://*.googleapis.com https://apis.google.com",
    "frame-src https://docs.google.com https://drive.google.com https://content.googleapis.com https://accounts.google.com",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");

/**
 * Google Picker で対象を選ぶ画面。選んだファイルの ID を `/setup/select` に送る。
 * アクセストークンを含むため、セットアップトークンを確かめた相手にだけ返すこと。
 */
export function pickerPage({
  target,
  token,
  accessToken,
  appId,
  developerKey,
  nonce,
}: PickerPageOptions) {
  const { title, description, button, field } = TARGETS[target];
  // `</script>` などで script 要素を閉じられないようにする
  const config = JSON.stringify({
    target,
    field,
    accessToken,
    appId,
    developerKey,
  }).replaceAll("<", "\\u003c");
  return page(
    title,
    html`<p>${description}</p>
      ${
        target === "spreadsheet"
          ? html`<p>
              新しく作る場合は、先に
              <a href="https://sheets.new" target="_blank" rel="noopener"
                >Google スプレッドシート</a
              >
              で作成してください。
            </p>`
          : ""
      }
      <p><button id="pick" type="button" disabled>${button}</button></p>
      <p id="status" role="status">Google Picker を読み込んでいます…</p>
      <noscript><p>JavaScript を有効にしてください。</p></noscript>
      <form id="selection" method="post" action="/setup/select">
        <input type="hidden" name="token" value="${token}" />
        <input type="hidden" name="${field}" />
      </form>
      <script id="picker-config" type="application/json">
        ${raw(config)}
      </script>
      <script nonce="${nonce}" src="https://apis.google.com/js/api.js"></script>
      <script nonce="${nonce}">
        ${raw(SCRIPT)};
      </script>`,
  );
}
