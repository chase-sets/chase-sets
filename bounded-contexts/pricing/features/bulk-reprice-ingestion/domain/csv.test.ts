import { describe, expect, it } from "vitest";
import {
  buildBulkRepriceCsvTemplate,
  buildBulkRepriceResultsCsv,
  parseBulkRepriceCsv,
  parseBulkRepriceJsonRows,
} from "./csv";

describe("parseBulkRepriceCsv", () => {
  it("parses valid rows with either sellerSku or listingId", () => {
    const csv = ["sellerSku,listingId,newPrice", "ABC-123,,12.99", ",lst_1,9.50"].join("\n");
    const rows = parseBulkRepriceCsv(csv);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      rowNumber: 2,
      sellerSku: "ABC-123",
      listingId: null,
      newPriceAmount: "12.99",
      validationErrors: [],
    });
    expect(rows[1]).toEqual({
      rowNumber: 3,
      sellerSku: null,
      listingId: "lst_1",
      newPriceAmount: "9.50",
      validationErrors: [],
    });
  });

  it("skips blank rows", () => {
    const csv = ["sellerSku,listingId,newPrice", "ABC-123,,12.99", ",,", ""].join("\n");
    const rows = parseBulkRepriceCsv(csv);
    expect(rows).toHaveLength(1);
  });

  it("flags rows missing both sellerSku and listingId", () => {
    const csv = ["sellerSku,listingId,newPrice", ",,12.99"].join("\n");
    const rows = parseBulkRepriceCsv(csv);
    expect(rows[0]!.validationErrors).toContain("Row must include a sellerSku or a listingId.");
  });

  it("flags a missing price", () => {
    const csv = ["sellerSku,listingId,newPrice", "ABC-123,,"].join("\n");
    const rows = parseBulkRepriceCsv(csv);
    expect(rows[0]!.validationErrors).toContain("Row is missing a new price.");
  });

  it("flags a non-money price", () => {
    const csv = ["sellerSku,listingId,newPrice", "ABC-123,,not-a-price"].join("\n");
    const rows = parseBulkRepriceCsv(csv);
    expect(rows[0]!.validationErrors[0]).toMatch(/not a valid positive money amount/);
  });

  it("flags a zero or negative price", () => {
    const csv = ["sellerSku,listingId,newPrice", "ABC-123,,0.00", "ABC-124,,-1.00"].join("\n");
    const rows = parseBulkRepriceCsv(csv);
    expect(rows[0]!.validationErrors).toHaveLength(1);
    expect(rows[1]!.validationErrors).toHaveLength(1);
  });

  it("flags prices above the shared numeric(12,2) money ceiling per row", () => {
    const rows = parseBulkRepriceCsv(
      ["sellerSku,listingId,newPrice", "ABC-123,,10000000000.00", "ABC-124,,9999999999.99"].join("\n"),
    );

    expect(rows[0]!.validationErrors).toEqual([
      "New price '10000000000.00' is not a valid positive money amount at or below 9999999999.99.",
    ]);
    expect(rows[1]!.validationErrors).toEqual([]);
  });

  it.each([
    { written: "0.3500", price: "0.35" },
    { written: "1050.0000", price: "1050.00" },
    { written: "9999999999.990", price: "9999999999.99" },
  ])("reads $written, which has only zeros after the cents, as $price", ({ written, price }) => {
    const csv = parseBulkRepriceCsv(["sellerSku,listingId,newPrice", `ABC-123,,${written}`].join("\n"));
    const json = parseBulkRepriceJsonRows([{ sellerSku: "ABC-123", newPriceAmount: written }]);
    for (const [row] of [csv, json]) expect(row).toMatchObject({ newPriceAmount: price, validationErrors: [] });
  });

  it.each(["10.505", "0.3501", "0.0049"])("refuses %s and never rounds it", (price) => {
    const [row] = parseBulkRepriceCsv(["sellerSku,listingId,newPrice", `ABC-123,,${price}`].join("\n"));
    expect(row).toMatchObject({
      newPriceAmount: price,
      validationErrors: [`New price '${price}' has more than two decimals.`],
    });
  });

  it.each(["0.0000", "1.00000x", "5."])("refuses %s as no price, by the name it was given", (price) => {
    const [row] = parseBulkRepriceCsv(["sellerSku,listingId,newPrice", `ABC-123,,${price}`].join("\n"));
    expect(row!.validationErrors).toEqual([
      `New price '${price}' is not a valid positive money amount at or below 9999999999.99.`,
    ]);
  });

  it("handles quoted fields with embedded commas", () => {
    const csv = ["sellerSku,listingId,newPrice", '"ABC, 123",,12.99'].join("\n");
    const rows = parseBulkRepriceCsv(csv);
    expect(rows[0]!.sellerSku).toBe("ABC, 123");
  });

  it("returns an empty array for an empty file", () => {
    expect(parseBulkRepriceCsv("")).toEqual([]);
  });
});

describe("parseBulkRepriceJsonRows", () => {
  it("parses and validates rows from JSON input", () => {
    const rows = parseBulkRepriceJsonRows([
      { sellerSku: "ABC-123", newPriceAmount: "12.99" },
      { listingId: "lst_1", newPriceAmount: 9.5 },
      {},
    ]);

    expect(rows).toHaveLength(3);
    expect(rows[0]!.validationErrors).toEqual([]);
    expect(rows[1]!.newPriceAmount).toBe("9.5");
    expect(rows[2]!.validationErrors.length).toBeGreaterThan(0);
  });
});

describe("buildBulkRepriceCsvTemplate", () => {
  it("includes the header row", () => {
    const template = buildBulkRepriceCsvTemplate();
    expect(template.split("\n")[0]).toBe("sellerSku,listingId,newPrice");
  });
});

describe("buildBulkRepriceResultsCsv", () => {
  it("renders one row per outcome", () => {
    const csv = buildBulkRepriceResultsCsv([
      {
        row_number: 1,
        seller_sku: "ABC-123",
        listing_id: null,
        requested_price_amount: "12.99",
        resolved_listing_id: "lst_1",
        previous_price_amount: "11.00",
        outcome: "applied",
        error_message: null,
      },
    ]);
    const lines = csv.split("\n");
    expect(lines[0]).toBe(
      "rowNumber,sellerSku,listingId,requestedPrice,resolvedListingId,previousPrice,outcome,errorMessage",
    );
    expect(lines[1]).toBe("1,ABC-123,,12.99,lst_1,11.00,applied,");
  });

  it("neutralizes spreadsheet formulas in every user-controlled result cell", () => {
    const csv = buildBulkRepriceResultsCsv([
      {
        row_number: 1,
        seller_sku: '=HYPERLINK("https://example.invalid")',
        listing_id: "+cmd",
        requested_price_amount: "12.99",
        resolved_listing_id: "-1+1",
        previous_price_amount: "11.00",
        outcome: "failed",
        error_message: "@SUM(1+1)",
      },
    ]);

    expect(csv.split("\n")[1]).toBe(
      '1,"\'=HYPERLINK(""https://example.invalid"")",\'+cmd,12.99,\'-1+1,11.00,failed,\'@SUM(1+1)',
    );
  });
});
