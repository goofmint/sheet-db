import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

/** 通信・時刻・ブラウザ起動の境界。テストでは差し替える。 */
export interface Host {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** 現在時刻（ミリ秒）。 */
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
  /** 既定のブラウザで URL を開く。開けなければ false を返す。 */
  openBrowser: (url: string) => Promise<boolean>;
}

/** URL を既定のブラウザで開くコマンドを返す。 */
export function browserCommand(
  platform: NodeJS.Platform,
  url: string,
): [command: string, args: string[]] {
  switch (platform) {
    case "darwin":
      return ["open", [url]];
    case "win32":
      // start は cmd の組み込みコマンド。最初の引数はウィンドウの題名として扱われる
      return ["cmd", ["/c", "start", "", url]];
    default:
      return ["xdg-open", [url]];
  }
}

/**
 * コマンドを起動し、成功したかを返す。
 * ブラウザが閉じるまで終了しない環境があるため、`waitMs` を過ぎても動いていれば成功とみなす。
 */
export function launch(
  command: string,
  args: readonly string[],
  waitMs = 2000,
): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    const timer = setTimeout(() => {
      resolve(true);
    }, waitMs);
    const finish = (succeeded: boolean) => {
      clearTimeout(timer);
      resolve(succeeded);
    };
    child.on("error", () => {
      finish(false);
    });
    child.on("exit", (code) => {
      finish(code === 0);
    });
    child.unref();
  });
}

export function createHost(): Host {
  return {
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now(),
    sleep: (ms) => delay(ms),
    openBrowser: (url) => launch(...browserCommand(process.platform, url)),
  };
}
