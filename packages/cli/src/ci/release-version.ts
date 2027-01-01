import { CliError } from "../errors.ts";

export interface ReleaseVersion {
  /** npm に公開するバージョン。タグから先頭の `v` を除いたもの。 */
  version: string;
  /** npm の dist-tag。プレリリースを `latest` にしない。 */
  distTag: "latest" | "next";
}

const NUMBER = "(?:0|[1-9]\\d*)";
/** 数字だけの識別子は先頭に 0 を付けられない（semver 2.0.0 の 9）。 */
const IDENTIFIER = `(?:${NUMBER}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const TAG = new RegExp(
  `^v(${NUMBER}\\.${NUMBER}\\.${NUMBER}(-${IDENTIFIER}(?:\\.${IDENTIFIER})*)?)$`,
);

/**
 * GitHub Release のタグ（`v<semver>`）から npm のバージョンを決める。
 * npm はビルドメタデータ（`+...`）を捨てて公開するため、付いたタグは受け付けない。
 * `.github/workflows/publish.yml` が、ビルドせずにこのファイルを直接読み込んで使う。
 */
export function parseReleaseTag(tag: string): ReleaseVersion {
  const match = TAG.exec(tag);
  if (match?.[1] === undefined) {
    throw new CliError(
      "タグは v<semver>（例: v0.1.0、v0.2.0-rc.1）にしてください。ビルドメタデータ（+...）は使えません。",
    );
  }
  return {
    version: match[1],
    distTag: match[2] === undefined ? "latest" : "next",
  };
}
