import type { MockInstance } from "vitest";

type ConsoleMethod = (typeof console)["log" | "warn" | "error"];

/** `console` のスパイに渡された構造化ログを、日時を除いて返す。 */
export function logsOf(
  spy: MockInstance<ConsoleMethod>,
): Record<string, unknown>[] {
  return spy.mock.calls.map(([line]: unknown[]) => {
    const entry = JSON.parse(String(line)) as Record<string, unknown>;
    delete entry.ts;
    return entry;
  });
}
