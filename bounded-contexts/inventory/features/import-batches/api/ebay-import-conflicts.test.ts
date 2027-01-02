import { describe, expect, it } from "vitest";
import { inventoryMutationFingerprint } from "../../../support/runtime-support/mutation-intent";
import { gradingCompanyKey } from "../../inventory-items/domain/grading-company";
import { EbayImportConflict, rowSlab } from "../domain/ebay-import-conflicts";
import {
  isInventoryImportSafeRawRow,
  prepareInventoryImportLegacySnapshot,
  prepareInventoryImportSnapshot,
  readInventoryImportSnapshotRow,
} from "./safe-snapshot";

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
    const conflict =
      Boolean(a) === Boolean(b) ? { kind: "listing", first: 2, second: 4 } : { kind: "parent", row: a ? 4 : 2 };
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText })).toThrow(
      expect.objectContaining({ conflicts: [conflict] }),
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
      "110,Color:Blue,TAG,#00123456,1",
      "111,,Technical Authentication & Grading,00123456,1",
      "110,Color=Red,PSA,00123456,1",
      "110,Color = Blue,,,1",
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

  it.each(["", "Size=S;M;L", "Size=S;M;L|Color=Red;Blue"])(
    "refuses a possible parent before or after the child: %s",
    (details) => {
      const parent = `101,${details},,,3`;
      const child = "101,Size=S,,,1";
      for (const [first, second, row] of [
        [parent, child, 2],
        [child, parent, 3],
      ] as const) {
        const csvText = [reportHeader, first, second].join("\n");
        expect(() => prepareInventoryImportSnapshot({ ...input, csvText })).toThrow(
          expect.objectContaining({ conflicts: [{ kind: "parent", row }] }),
        );
      }
    },
  );

  it("accepts distinct multi-dimension children on the same listing", () => {
    const csvText = [
      reportHeader,
      "101,Color=Blue|Size=L,,,1",
      "101,Color=Red|Size=L,,,1",
      "101,Size=S|Color=Red,,,1",
    ].join("\n");
    expect(prepareInventoryImportSnapshot({ ...input, csvText }).rows).toHaveLength(3);
  });

  it("detects a duplicate child when its dimensions change order, separators and spacing", () => {
    const csvText = [reportHeader, "101,Size=L|Color=Blue,,,1", "101,Color = Blue | Size: L,,,1"].join("\n");
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText })).toThrow(
      expect.objectContaining({ conflicts: [{ kind: "listing", first: 2, second: 3 }] }),
    );
  });

  it.each(["Color: Red", "Color=Red", "Color = Red"])("compares variation separators and spacing: %s", (details) => {
    const csvText = [reportHeader, "101,Color:Red,,,1", `101,${details},,,1`].join("\n");
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText })).toThrow(
      expect.objectContaining({ conflicts: [{ kind: "listing", first: 2, second: 3 }] }),
    );
  });

  it("reads the filled grader descriptor beside an empty item-specific column", () => {
    const csvText =
      "Item number,C:Professional Grader,CD:Professional Grader - (ID: 27501),Certification Number\n101,,PSA,12345678\n102,,PSA,12345678";
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText })).toThrow(
      expect.objectContaining({ conflicts: [{ kind: "slab", first: 2, second: 3 }] }),
    );
  });

  it.each(["101,1.23E+11,,,1", "101,,TAG,1.23E+11,1"])(
    "rejects rounded variation or certificate numbers: %s",
    (line) => {
      expect(() => prepareInventoryImportSnapshot({ ...input, csvText: header + "\n" + line })).toThrow(
        expect.objectContaining({ conflicts: [{ kind: "notation", row: 2 }] }),
      );
    },
  );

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

  it("keeps distinct variations, and the grader and number of each row that names one card", () => {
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
    expect(snapshot.rows.map(({ values }) => [values.ebayGrader, values.ebayCertificate])).toEqual([
      ["PSA", "00123456"],
      ["BGS", "00123456"],
      ["PSA", "123456"],
      ...Array.from({ length: 4 }, () => [undefined, undefined]),
    ]);
    expect(snapshot.rows.every((row) => rowSlab(row.values) === null || isInventoryImportSafeRawRow(row.rawRow))).toBe(
      true,
    );
    expect(snapshot.rows.map((row) => row.values.namesOneCard)).toEqual([
      "true",
      "true",
      "true",
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it.each([
    ["CGC", "CGC Cards"],
    ["CGC", "certified  guaranty company (CGC)"],
    ["BGS", "Beckett Grading Services (BGS)"],
    ["BGS", "BGS/Beckett"],
    ["ACE", "Ace Grading"],
    ["TAG", "Technical Authentication & Grading"],
    ["PSA", " psa "],
    ["RCG", "Revolution Card Grading (RCG)"],
    ["BCCG", "Beckett Collectors Club Grading (BCCG)"],
    ["AGS", "Automated Grading Systems"],
    ["FCG", "Forensic Card Grading"],
  ])("knows %s written as %s for one grading company", (company, written) => {
    expect(gradingCompanyKey(written)).toBe(company);
    const csvText = [header, `101,,${company},00123456,1`, `102,,${written},# 00123456,1`].join("\n");
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText })).toThrow(
      expect.objectContaining({ conflicts: [{ kind: "slab", first: 2, second: 3 }] }),
    );
  });

  it("reads a stored row with its grader and certificate number, and one an earlier release stored without", () => {
    const csvText = header + "\n101,,Certified Guaranty Company (CGC),# 0012 3456,1";
    const [row] = prepareInventoryImportSnapshot({ ...input, csvText }).rows;
    expect(readInventoryImportSnapshotRow(row)).toEqual(row);
    expect(rowSlab(row!.rawRow)).toEqual({ gradingCompany: "CGC", certificationNumber: "00123456" });
    const { ebayGrader: _grader, ebayCertificate: _certificate, ...values } = row!.values;
    const { rowFingerprint: _old, ...intent } = { ...row!, values, rawRow: values };
    const stored = { ...intent, rowFingerprint: inventoryMutationFingerprint(intent) };
    expect(readInventoryImportSnapshotRow(stored)).toEqual(stored);
    expect(rowSlab(values)).toBeNull();
  });

  it("still takes a file whose grader is text we don't store", () => {
    const [row] = prepareInventoryImportSnapshot({ ...input, csvText: header + "\n101,,https://a.example,123,1" }).rows;
    expect(row!.values).toMatchObject({ namesOneCard: "true" });
    expect(JSON.stringify(row)).not.toContain("a.example");
  });

  it("doesn't let a file say that its rows name one card", () => {
    const csvText = "catalogItemId,totalQuantity,namesOneCard\ncat_1,1,true";
    const [row] = prepareInventoryImportSnapshot({ ...input, sourceKey: "native-csv", csvText }).rows;
    expect(row!.values).not.toHaveProperty("namesOneCard");
  });

  it("does not reinterpret an accepted legacy job or apply eBay rules to other sources", () => {
    expect(prepareInventoryImportLegacySnapshot({ ...input, csvText: repeated }).rows).toHaveLength(2);
    expect(prepareInventoryImportSnapshot({ ...input, sourceKey: "native-csv", csvText: repeated }).rows).toHaveLength(
      2,
    );
    expect(() => prepareInventoryImportSnapshot({ ...input, csvText: repeated })).toThrow(EbayImportConflict);
  });
});
