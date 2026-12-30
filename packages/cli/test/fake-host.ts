import type { Host } from "../src/host.ts";

/** `Response.error()` の代わりに、通信エラーを表す。 */
export const NETWORK_ERROR = Symbol("network error");
export type Reply = Response | typeof NETWORK_ERROR;

export const json = (body: unknown, status = 200) =>
  Response.json(body, { status });

/**
 * 通信せず、時計も `sleep` で進むだけの Host。
 * `replies` を順に返し、尽きたらトークンの発行と完了を返す。
 */
export function createFakeHost(replies: Reply[] = [], browser = true) {
  const queue = [...replies];
  const requests: { url: string; init: RequestInit }[] = [];
  const opened: string[] = [];
  let time = 0;
  const host: Host = {
    fetch(url, init) {
      requests.push({ url, init });
      const reply =
        queue.shift() ??
        json(
          init.method === "POST"
            ? { token: "to-ken_1" }
            : { state: "completed" },
        );
      return reply === NETWORK_ERROR
        ? Promise.reject(new TypeError("fetch failed"))
        : Promise.resolve(reply);
    },
    now: () => time,
    sleep(ms) {
      time += ms;
      return Promise.resolve();
    },
    openBrowser(url) {
      opened.push(url);
      return Promise.resolve(browser);
    },
  };
  return { host, requests, opened, elapsed: () => time };
}
