import { describe, expect, it } from "vitest";
import {
  buildNativeInventoryExportCsv,
  buildNativeInventoryImportCsvTemplate,
  ImportCsvError,
  importRowWithinLimits,
  parseImportCsv,
  parseImportCsvWithHeaders,
} from "./csv";

describe("parseImportCsv", () => {
  it("reports spreadsheet positions without renumbering durable rows or splitting quoted newlines", () => {
    const sourceRowNumbers: number[] = [];
    const rows = parseImportCsv('\nTitle\n"one\ncard"\n\nnext\n', sourceRowNumbers);
    expect(rows.map((row) => row.rowNumber)).toEqual([2, 3]);
    expect(sourceRowNumbers).toEqual([2, 3, 5]);
  });

  it("parses a valid stock intake row with dynamic option columns", () => {
    const rows = parseImportCsv(
      [
        "catalogItemId,storageLocationId,totalQuantity,option:condition,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap",
        "cat_1,loc_1,3,opt_near_mint,12.50,USD,2",
      ].join("\n"),
    );

    expect(rows).toEqual([
      {
        rowNumber: 2,
        values: {
          catalogItemId: "cat_1",
          storageLocationId: "loc_1",
          totalQuantity: "3",
          "option:condition": "opt_near_mint",
          listingPriceAmount: "12.50",
          listingPriceCurrencyCode: "USD",
          listingQuantityCap: "2",
        },
      },
    ]);
  });

  it("keeps quoted commas inside row notes and skips blank rows", () => {
    const rows = parseImportCsv(
      ["catalogItemId,storageLocationId,totalQuantity,rowNote", 'cat_1,loc_1,1,"front clean, back whitening"', ""].join(
        "\r\n",
      ),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]?.values.rowNote).toBe("front clean, back whitening");
  });

  it("refuses a row of more than 256 KiB and reads the others", () => {
    const most = 256 * 1_024;
    const rows = parseImportCsv(
      [
        "sku,note",
        `A,${"x".repeat(most - 2)}`,
        `B,${"x".repeat(most - 1)}`,
        `C,"${"\u00e9".repeat(most / 2)}"`,
        "D,",
      ].join("\r\n"),
    );
    expect(rows.map((row) => [row.rowNumber, row.values.sku, row.refusal !== undefined])).toEqual([
      [2, "A", false],
      [3, "", true],
      [4, "", true],
      [5, "D", false],
    ]);
    expect(rows[1]?.refusal).toBe(
      "Row 3 is larger than 256 KiB, the most one row may have. Shorten it, then import it again.",
    );
  });

  it("reads a long row of a record that counts only whole", () => {
    const note = "x".repeat(300 * 1_024);
    const { rows } = parseImportCsvWithHeaders(`sku,note\nA,${note}`);
    expect(rows).toEqual([{ rowNumber: 2, values: { sku: "A", note } }]);
  });

  it("refuses a file whose column names are more than a row may have", () => {
    const names = (count: number) => Array.from({ length: count }, (_, at) => `c${at}`).join(",");
    expect(parseImportCsv(names(2_000))).toEqual([]);
    for (const text of [`\n${names(2_001)}\n1`, `\n${"a".repeat(256 * 1_024 + 1)}\n1`]) {
      expect(() => parseImportCsv(text)).toThrow(
        new ImportCsvError("size", 2, "Import CSV has too many or too long headers."),
      );
    }
  });
});

describe("importRowWithinLimits", () => {
  it("refuses a row that was read before by its columns and its size", () => {
    const wide = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`c${at}`, "1"]));
    const row = (values: Record<string, string>) => importRowWithinLimits({ rowNumber: 7, values }).refusal;
    expect(row(wide(2_000))).toBeUndefined();
    expect(row(wide(2_001))).toBe(
      "Row 7 has more than 2,000 columns, the most one row may have. Leave out those you don't need, then import it again.",
    );
    expect(row({ note: "x".repeat(256 * 1_024 - 4) })).toBeUndefined();
    expect(row({ note: "x".repeat(256 * 1_024 - 3) })).toContain("Row 7 is larger than 256 KiB");
  });
});

describe("buildNativeInventoryImportCsvTemplate", () => {
  it("renders native headers and active storage location examples", () => {
    const csv = buildNativeInventoryImportCsvTemplate([
      { storage_location_id: "loc_main", name: "Main shelf" },
      { storage_location_id: "loc_case", name: 'Case "A", top' },
    ]);

    expect(csv.split("\n")[0]).toBe(
      "catalogItemId,storageLocationId,totalQuantity,acquisitionOccurredAt,option:form,option:condition,acquisitionCostAmount,acquisitionCostCurrencyCode,sellerSku,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap,rowNote",
    );
    expect(csv).toContain("cat_example,loc_main,1,,Raw,Near Mint,,,,,,,Example for Main shelf");
    expect(csv).toContain('cat_example,loc_case,1,,Raw,Near Mint,,,,,,,"Example for Case ""A"", top"');
  });

  it("renders a header-only template when the account has no active storage locations", () => {
    expect(buildNativeInventoryImportCsvTemplate([])).toBe(
      "catalogItemId,storageLocationId,totalQuantity,acquisitionOccurredAt,option:form,option:condition,acquisitionCostAmount,acquisitionCostCurrencyCode,sellerSku,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap,rowNote",
    );
  });
});

describe("buildNativeInventoryExportCsv", () => {
  it("renders current inventory in native import format with dynamic option columns", () => {
    const csv = buildNativeInventoryExportCsv([
      {
        catalog_item_id: "cat_1",
        storage_location_id: "loc_1",
        total_quantity: 3,
        selected_options: [
          { dimensionId: "form", optionId: "Raw" },
          { dimensionId: "condition", optionId: "Near Mint" },
        ],
        acquisition_cost_amount: "1.25",
        acquisition_cost_currency_code: "CAD",
      },
      {
        catalog_item_id: "cat_2",
        storage_location_id: "loc_2",
        total_quantity: 0,
        selected_options: [{ dimensionId: "language", optionId: "en" }],
        acquisition_cost_amount: null,
        acquisition_cost_currency_code: null,
        seller_sku: "seller-2",
        listing_price_amount: "5.00",
        listing_price_currency_code: "USD",
        listing_quantity_cap: 2,
        row_note: "quoted, note",
      },
    ]);

    expect(csv).toBe(
      [
        "catalogItemId,storageLocationId,totalQuantity,acquisitionOccurredAt,option:form,option:condition,option:language,acquisitionCostAmount,acquisitionCostCurrencyCode,sellerSku,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap,rowNote",
        "cat_1,loc_1,3,,Raw,Near Mint,,1.25,CAD,,,,,",
        'cat_2,loc_2,0,,,,en,,,seller-2,5.00,USD,2,"quoted, note"',
      ].join("\n"),
    );
  });

  it("renders a header-only export when the account has no inventory", () => {
    expect(buildNativeInventoryExportCsv([])).toBe(
      "catalogItemId,storageLocationId,totalQuantity,acquisitionOccurredAt,acquisitionCostAmount,acquisitionCostCurrencyCode,sellerSku,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap,rowNote",
    );
  });
});
