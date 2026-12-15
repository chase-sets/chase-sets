import { describe, expect, it } from "vitest";
import { EbayImportConflict } from "../domain/ebay-import-conflicts";
import { prepareInventoryImportLegacySnapshot, prepareInventoryImportSnapshot } from "./safe-snapshot";

const input = { accountId: "acc_example", sourceKey: "ebay-csv" } as const;
const header = "Item ID,Variation ID,Professional Grader,Certification Number,Available quantity";
const reportHeader =
  "Item number,Variation details,CD:Professional Grader - (ID: 27501),CDA:Certification Number - (ID: 27503),Available quantity";
const repeated = [header, "101,red,PSA,00123456,1", "102,blue,Professional Sports Authenticator (PSA),00123456,1"].join(
  "\n",
);

describe("eBay inventory import preflight", () => {
  it.each(["add", "replace"] as const)("rejects a repeated slab before %s can be staged", (quantityMode) => {
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText: repeated, quantityMode })).toThrow(
      expect.objectContaining({ conflicts: [{ kind: "slab", first: 2, second: 3 }], total: 1 }),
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
      expect.objectContaining({ conflicts: [{ kind: "slab", first: 2, second: 102 }] }),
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
      expect.objectContaining({ conflicts: [{ kind: "listing", first: 2, second: 4 }] }),
    );
  });

  it("does not allow two available copies of a single certificate", () => {
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText: header + "\n101,,PSA,12345,2" })).toThrow(
      expect.objectContaining({ conflicts: [{ kind: "quantity", row: 2 }] }),
    );
  });

  it("checks the report's named descriptors regardless of numeric suffix, preserving both conflicts", () => {
    const csvText = [
      reportHeader.replace("27501", "953").replace("27503", "954"),
      "110,Size=L|Color=Blue,TAG,#00123456,1",
      "111,,Technical Authentication & Grading,00123456,1",
      "110,Color=Red|Size=L,PSA,00123456,1",
      "110,Color = Blue; Size = L,,,1",
    ].join("\n");
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText })).toThrow(
      expect.objectContaining({
        total: 2,
        conflicts: [
          { kind: "slab", first: 2, second: 3 },
          { kind: "listing", first: 2, second: 5 },
        ],
      }),
    );
  });

  it("distinguishes variations in the report and ignores placeholders on lots", () => {
    const csvText = [reportHeader, "101,Size=L,TAG,NONE,3", "101,Size=M,TAG,0,4", "101,Size=S,TAG,0000,2"].join("\n");
    expect(prepareInventoryImportSnapshot({ ...input, csvText }).rows).toHaveLength(3);
  });

  it("uses descriptor names, not the CD or CDA prefix, when reading item specifics", () => {
    const csvText = "Item number,CDA:Professional Grader,CD:Certification Number\n101,PSA,00123456\n102,PSA,#00123456";
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText })).toThrow(
      expect.objectContaining({ conflicts: [{ kind: "slab", first: 2, second: 3 }] }),
    );
  });

  it("does not let storage location distinguish two copies of a listing", () => {
    const csvText = [reportHeader + ",storageLocationId", "101,,,,1,shelf-a", "101,,,,1,shelf-b"].join("\n");
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText })).toThrow(
      expect.objectContaining({ conflicts: [{ kind: "listing", first: 2, second: 3 }] }),
    );
  });

  it("reports scientific notation separately instead of confusing rounded item numbers for duplicates", () => {
    const csvText = [reportHeader, "1.25E+11,,,,2", "1.25e+11,,,,3"].join("\n");
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText })).toThrow(
      expect.objectContaining({
        conflicts: [
          { kind: "notation", row: 2 },
          { kind: "notation", row: 3 },
        ],
      }),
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
