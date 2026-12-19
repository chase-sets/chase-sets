import { describe, expect, it } from "vitest";
import {
  deriveTcgplayerStagedImportExpectedState,
  deriveTcgplayerStagedImportReadbackVerdict,
  deriveTcgplayerStagedImportReconciliationVerdict,
  preflightTcgplayerStagedImport,
  type TcgplayerStagedImportReadback,
  type TcgplayerStagedImportReadbackAuthority,
  type TcgplayerStagedImportReadbackRow,
} from "../domain/tcgplayer-staged-import-readback-verdict";

// The seller portal's Staged export writes TCG Marketplace Price at four decimal places ("0.2000"),
// while composed uploads use two. Synthetic rows only; no provider data.
function row(
  id: string,
  total: number,
  add: string,
  price: string,
  title = `Title ${id}`,
): TcgplayerStagedImportReadbackRow {
  return {
    id,
    sellerColumns: {
      "Total Quantity": String(total),
      "Add to Quantity": add,
      "TCG Marketplace Price": price,
      Title: title,
    },
    marketColumns: { "TCG Low Price": "0.3600" },
  };
}
const complete = (rows: readonly TcgplayerStagedImportReadbackRow[]): TcgplayerStagedImportReadback => ({
  rows,
  completeness: { kind: "complete", expectedRows: rows.length },
});
const worker: TcgplayerStagedImportReadbackAuthority = {
  origin: "worker",
  method: "GET",
  path: "/Admin/Pricing/DownloadStagedInventoryExportCSV",
  status: 200,
  contentType: "text/csv",
};
const pre = complete([row("101", 3, "0", "1.1500"), row("102", 1, "0", "0.2000")]);
const members = [
  {
    externalKey: "product:101",
    basisTotalQuantity: 3,
    basisPriceAmountMinor: 115,
    csvRow: { "Add to Quantity": "-2", "TCG Marketplace Price": "1.00" },
  },
];
const post = complete([row("101", 1, "-2", "1.0000"), row("102", 1, "0", "0.2000")]);

describe("a Staged export that writes prices at four decimal places", () => {
  it("proceeds on a basis whose price is the same exact cents", () => {
    expect(preflightTcgplayerStagedImport(pre, members)).toMatchObject({ kind: "proceed" });
  });

  it("proves the bracket when the final read writes the composed price at four places", () => {
    expect(deriveTcgplayerStagedImportReadbackVerdict({ pre, post, members, authority: worker })).toEqual({
      kind: "applied",
      counts: { preRows: 2, postRows: 2, members: 1 },
    });
  });

  it("proves a later reconciliation read in either scale against the journaled expected state", async () => {
    const expected = await deriveTcgplayerStagedImportExpectedState(pre, members);
    if (!expected) throw new Error("expected state unavailable");
    const twoPlaces = complete([row("101", 1, "-2", "1.00"), row("102", 1, "0", "0.20")]);
    for (const read of [post, twoPlaces])
      expect(
        await deriveTcgplayerStagedImportReconciliationVerdict({ expected, post: read, authority: worker }),
      ).toEqual({
        kind: "applied",
        counts: { preRows: 2, postRows: 2, members: 1 },
      });
  });

  it("still refuses a basis price with sub-cent digits", () => {
    const subCent = complete([row("101", 3, "0", "1.1501"), row("102", 1, "0", "0.2000")]);
    expect(preflightTcgplayerStagedImport(subCent, members)).toMatchObject({ kind: "basis-diverged" });
  });

  it("still reports a member whose final price differs by a cent", () => {
    const short = complete([row("101", 1, "-2", "1.0100"), row("102", 1, "0", "0.2000")]);
    expect(deriveTcgplayerStagedImportReadbackVerdict({ pre, post: short, members, authority: worker })).toMatchObject({
      kind: "outcome-unknown",
      reason: "member-projection-mismatch",
    });
  });

  it("still reports a non-member whose price moved, whatever the scale", () => {
    const drift = complete([row("101", 1, "-2", "1.0000"), row("102", 1, "0", "0.2100")]);
    expect(deriveTcgplayerStagedImportReadbackVerdict({ pre, post: drift, members, authority: worker })).toMatchObject({
      kind: "outcome-unknown",
      reason: "non-member-drift",
    });
  });
});
