import { describe, expect, it } from "vitest";
import { CliError } from "../errors.ts";
import { parseReleaseTag } from "./release-version.ts";

describe("parseReleaseTag", () => {
  it.each(["0.1.0", "1.0.0", "10.20.30"])("v%s は latest にする", (version) => {
    expect(parseReleaseTag(`v${version}`)).toEqual({
      version,
      distTag: "latest",
    });
  });

  it.each(["0.2.0-rc.1", "1.0.0-0", "1.0.0-alpha-1.0a", "1.0.0--"])(
    "プレリリース v%s は next にする",
    (version) => {
      expect(parseReleaseTag(`v${version}`)).toEqual({
        version,
        distTag: "next",
      });
    },
  );

  it.each([
    "",
    "v",
    "0.1.0",
    "V0.1.0",
    "vv0.1.0",
    "v1.2",
    "v1.2.3.4",
    "v01.2.3",
    "v1.2.3-",
    "v1.2.3-01",
    "v1.2.3-a..b",
    "v1.2.3+build",
    "v1.2.3 ",
    "v1.2.3\n",
    "vmajor",
    "release-1",
    "v1.2.3;id",
  ])("%j は拒否する", (tag) => {
    expect(() => parseReleaseTag(tag)).toThrow(CliError);
  });
});
