import { describe, expect, it } from "vitest";
import { ensureDefaultSheets } from "../src/sheets/index.ts";
import { fakeClient, sheet } from "./fake-sheets-client.ts";
import { suffixedSheetsClient } from "./suffixed-sheets-client.ts";

describe("suffixedSheetsClient", () => {
  it("既定シートの処理を、接尾辞の付いたシートだけに行う", async () => {
    const { client, cells } = fakeClient({
      _Users: sheet([["keep"]]),
      _Users_x1: sheet([["username"], ["{}"], ["alice"]]),
    });
    const suffixed = suffixedSheetsClient(client, "_x1");

    const reports = await ensureDefaultSheets(suffixed);

    expect(
      reports.map(({ sheetName, created }) => [sheetName, created]),
    ).toEqual([
      ["_Users", false],
      ["_Groups", true],
      ["_Files", true],
    ]);
    expect(cells("_Users")).toEqual([["keep"]]);
    expect(cells("_Users_x1")[0]).toContain("objectId");
    const { sheets } = await client.getSpreadsheetMeta();
    expect(sheets.map(({ title }) => title)).toEqual([
      "_Users",
      "_Users_x1",
      "_Groups_x1",
      "_Files_x1",
    ]);
  });

  it("範囲のシート名を、引用符の有無にかかわらず置き換える", async () => {
    const { client } = fakeClient({ A_x1: sheet() });
    const suffixed = suffixedSheetsClient(client, "_x1");

    await suffixed.updateValues("A!A1:A1", [["a"]]);
    await suffixed.batchUpdateValues([{ range: "'A'!A2", values: [["b"]] }]);
    await suffixed.batchGetValues(["A!1:2"]);
    await suffixed.clearValues("'A'!1:1");

    expect(client.updateValues).toHaveBeenCalledWith("'A_x1'!A1:A1", [["a"]]);
    expect(client.batchUpdateValues).toHaveBeenCalledWith([
      { range: "'A_x1'!A2", values: [["b"]] },
    ]);
    expect(client.batchGetValues).toHaveBeenCalledWith(["'A_x1'!1:2"]);
    expect(client.clearValues).toHaveBeenCalledWith("'A_x1'!1:1");
    expect(() => suffixed.getValues("A1")).toThrow();
  });
});
