/** `$options` に指定できる文字。 */
const OPTIONS_PATTERN = /^[imxs]*$/;

/**
 * Parse の `$regex` / `$options` を JavaScript の RegExp に変換する（設計 §4.3）。
 * SDK の `startsWith` などが使う `\Q…\E`（引用）と、JavaScript に無い `x` オプションは
 * ここで展開する。変換できなければ SyntaxError。
 */
export function toRegExp(pattern: string, options = ""): RegExp {
  if (!OPTIONS_PATTERN.test(options)) throw new SyntaxError("invalid options");
  const flags = new Set(options);
  const extended = flags.delete("x");
  return new RegExp(expand(pattern, extended), [...flags].join(""));
}

function expand(pattern: string, extended: boolean): string {
  let output = "";
  let inClass = false;
  let i = 0;
  while (i < pattern.length) {
    const char = pattern.charAt(i);
    if (char === "\\") {
      const next = pattern.charAt(i + 1);
      if (next === "Q") {
        const close = pattern.indexOf("\\E", i + 2);
        const end = close === -1 ? pattern.length : close;
        output += escapeLiteral(pattern.slice(i + 2, end));
        i = end + 2;
        continue;
      }
      // 対応する \Q の無い \E は、PCRE と同じく無視する
      if (next !== "E") output += char + next;
      i += 2;
      continue;
    }
    if (extended && !inClass) {
      if (/\s/.test(char)) {
        i += 1;
        continue;
      }
      if (char === "#") {
        const newline = pattern.indexOf("\n", i);
        i = newline === -1 ? pattern.length : newline + 1;
        continue;
      }
    }
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    output += char;
    i += 1;
  }
  return output;
}

function escapeLiteral(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
}
