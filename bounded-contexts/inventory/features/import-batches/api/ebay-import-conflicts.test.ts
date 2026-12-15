import { describe, expect, it } from "vitest";
import { EbayImportConflict } from "../domain/ebay-import-conflicts";
import { prepareInventoryImportLegacySnapshot, prepareInventoryImportSnapshot } from "./safe-snapshot";

const input = { accountId: "acc_example", sourceKey: "ebay-csv" } as const;
const header = "Item ID,Variation ID,Professional Grader,Certification Number,Available quantity";
const repeated = [header, "101,red,PSA,00123456,1", "102,blue,Professional Sports Authenticator (PSA),00123456,1"].join(
  "\n",
);

describe("eBay inventory import preflight", () => {
  it.each(["add", "replace"] as const)("rejects a repeated slab before %s can be staged", (quantityMode) => {
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText: repeated, quantityMode })).toThrow(
      expect.objectContaining({ conflict: { kind: "slab", first: 2, second: 3 } }),
    );
  });

  it("compares certificate evidence across work pages and ignores grade, SKU and listing differences", () => {
    const parsedRows = Array.from({ length: 101 }, (_, index) => ({
      rowNumber: index + 2,
      values: {
        "Listing ID": String(500 + index),
        "C:Professional Grader": index === 0 ? "psa" : "PSA",
        "C:Certification Number": index === 100 ? "00 123" : index === 0 ? "00123" : "",
        Grade: String(index),
        SKU: String(index),
      },
    }));
    expect(() => prepareInventoryImportSnapshot({ ...input, parsedRows })).toThrow(
      expect.objectContaining({ conflict: { kind: "slab", first: 2, second: 102 } }),
    );
  });

  it.each([
    ["", ""],
    ["red", "RED"],
    ["red", ""],
    ["", "blue"],
  ])("stops overlapping listing variations %s and %s", (a, b) => {
    const csvText = [header, `101,${a},,,1`, "", `101,${b},,,1`].join("\n");
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText })).toThrow(
      expect.objectContaining({ conflict: { kind: "listing", first: 2, second: 4 } }),
    );
  });

  it("does not allow two available copies of a single certificate", () => {
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText: header + "\n101,,PSA,12345,2" })).toThrow(
      expect.objectContaining({ conflict: { kind: "quantity", row: 2 } }),
    );
  });

  it("keeps distinct variations, graders and leading zeroes without persisting certificate fields", () => {
    const csvText = [
      header,
      "101,red,PSA,00123456,1",
      "101,blue,BGS,00123456,1",
      "102,,PSA,123456,1",
      "103,,PSA,N/A,3",
      "104,,PSA,N/A,2",
      ",,,,2",
      ",,,,2",
    ].join("\n");
    const snapshot = prepareInventoryImportSnapshot({ ...input, csvText });
    expect(snapshot.rows).toHaveLength(7);
    expect(JSON.stringify(snapshot)).not.toContain("00123456");
    expect(JSON.stringify(snapshot)).not.toContain("PSA");
  });

  it("does not reinterpret an accepted legacy job or apply eBay rules to other sources", () => {
    expect(prepareInventoryImportLegacySnapshot({ ...input, csvText: repeated }).rows).toHaveLength(2);
    expect(prepareInventoryImportSnapshot({ ...input, sourceKey: "native-csv", csvText: repeated }).rows).toHaveLength(
      2,
    );
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText: repeated })).toThrow(EbayImportConflict);
  });
});
