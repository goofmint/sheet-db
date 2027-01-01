import type { CommandOptions, CommandResult, Host } from "../src/host.ts";

/** `Response.error()` の代わりに、通信エラーを表す。 */
export const NETWORK_ERROR = Symbol("network error");
export type Reply = Response | typeof NETWORK_ERROR;

export const json = (body: unknown, status = 200) =>
  Response.json(body, { status });

/** コマンドの応答。`undefined` はコマンドが無いことを表す。 */
type CommandHandler = (command: string) => Partial<CommandResult> | undefined;

/**
 * 通信せず、時計も `sleep` で進むだけの Host。
 * `replies` を順に返し、尽きたらトークンの発行と完了を返す。
 * 外部コマンドは実行せず、引数を空白でつないだ文字列を `runCommand` に渡す。
 */
export function createFakeHost(
  replies: Reply[] = [],
  browser = true,
  runCommand: CommandHandler = () => undefined,
) {
  const queue = [...replies];
  const requests: { url: string; init: RequestInit }[] = [];
  const opened: string[] = [];
  const commands: { command: string; options: CommandOptions }[] = [];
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
    run(name, args, options) {
      const command = [name, ...args].join(" ");
      commands.push({ command, options });
      const result = runCommand(command);
      return Promise.resolve(
        result && { exitCode: 0, stdout: "", stderr: "", ...result },
      );
    },
  };
  return { host, requests, opened, commands, elapsed: () => time };
}
