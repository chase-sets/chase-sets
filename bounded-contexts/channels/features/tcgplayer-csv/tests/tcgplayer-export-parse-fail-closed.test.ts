import { describe, expect, it } from "vitest";
import {
  formatTcgplayerMinorUnits,
  parseTcgplayerFullExport,
  parseTcgplayerFullExportWithDiagnostics,
  parseTcgplayerMoneyToMinorUnits,
} from "../domain/csv";
import { tcgplayerLiveExportHeader } from "../domain/profile";
import { tcgplayerRowRefusalReasons } from "../domain/contracts";

const stagedHeader = ["TCGplayer Id", "Condition", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"];

describe("tcgplayer-export-parse-fail-closed", () => {
  it("derives the complete refusal grammar from one exported array", () => {
    expect(tcgplayerRowRefusalReasons).toEqual([
      "invalid-input",
      "header-mismatch",
      "header-missing-required-column",
      "header-duplicate-column",
      "row-width-mismatch",
      "unterminated-quoted-field",
      "empty-export",
      "duplicate-row-identity",
      "invalid-integer",
      "record-limit-exceeded",
    ]);
  });
  it("pins the exact P2 Live header and preserves provider price text while deriving exact cents", () => {
    const csv = `${tcgplayerLiveExportHeader.join(",")}\r\nsynthetic-row`;
    const fields = tcgplayerLiveExportHeader.map((column) => {
      if (column === "TCGplayer Id") return "90000001";
      if (column === "Condition") return "Near Mint";
      if (column === "Total Quantity") return "5";
      if (column === "Add to Quantity") return "0";
      if (column === "TCG Marketplace Price") return "0.2600";
      return `synthetic-${column}`;
    });
    const result = parseTcgplayerFullExport(
      { csv: csv.replace("synthetic-row", fields.join(",")), surface: "live" },
      { maxRecords: 1 },
    );
    expect(result).toMatchObject({
      kind: "parsed",
      completeness: "unverified",
      parsedRowCount: 1,
      rows: [{ externalKey: "product:90000001", priceAmountText: "0.2600", priceAmountMinor: 26 }],
    });
  });

  it.each([
    ["0.2000", 20],
    ["0.2600", 26],
    ["2.5900", 259],
    ["1.46", 146],
    ["0.2001", null],
    ["-0.20", null],
    ["1e2", null],
    ["90071992547409.92", null],
  ])("parses %s without rounding", (text, expected) => {
    expect(parseTcgplayerMoneyToMinorUnits(text)).toBe(expected);
  });

  it("keeps extra Staged columns as opaque evidence and the original SKU-based Channels key", () => {
    const csv = `${stagedHeader.join(",")},Product ID\n12345,Near Mint,4,-2,4.2600,unverified`;
    expect(parseTcgplayerFullExport({ csv, surface: "staged" }, { maxRecords: 1 })).toMatchObject({
      kind: "parsed",
      rows: [
        {
          externalKey: "product:12345",
          totalQuantity: 4,
          pendingQuantityDelta: -2,
          priceAmountMinor: 426,
          referenceColumns: { "Product ID": "unverified" },
        },
      ],
    });
  });

  it("skips custom listing rows, reports their count, and refuses duplicate custom ids", () => {
    const csv = [
      stagedHeader.join(","),
      "12345,Near Mint,4,0,4.26",
      "C-12345,Near Mint,2,0,2.00",
      "C-67890,Lightly Played,1,0,1.00",
    ].join("\n");
    expect(parseTcgplayerFullExport({ csv, surface: "staged" }, { maxRecords: 10 })).toMatchObject({
      kind: "parsed",
      parsedRowCount: 1,
      rows: [{ externalKey: "product:12345" }],
    });
    expect(parseTcgplayerFullExportWithDiagnostics({ csv, surface: "staged" }, { maxRecords: 10 })).toEqual({
      parsed: expect.objectContaining({ parsedRowCount: 1 }),
      customListingRowCount: 2,
      customListings: [
        expect.objectContaining({ externalId: "C-12345", conditionText: "Near Mint", quantity: 2, rowNumber: 3 }),
        expect.objectContaining({ externalId: "C-67890", conditionText: "Lightly Played", quantity: 1, rowNumber: 4 }),
      ],
    });
    expect(
      parseTcgplayerFullExport(
        {
          csv: [stagedHeader.join(","), "C-12345,Near Mint,1,0,1.00", "C-12345,Near Mint,2,0,2.00"].join("\n"),
          surface: "staged",
        },
        { maxRecords: 10 },
      ),
    ).toEqual({ kind: "refused", reason: "duplicate-row-identity" });
  });

  it("reads a listing with photos whole and keeps what it cannot read apart from a value", () => {
    const header = [...tcgplayerLiveExportHeader];
    const row = (values: Readonly<Record<string, string>>) => header.map((column) => values[column] ?? "").join(",");
    const ordinary = row({
      "TCGplayer Id": "12345",
      Condition: "Near Mint",
      "Total Quantity": "4",
      "Add to Quantity": "0",
      "TCG Marketplace Price": "4.26",
    });
    const csv = [
      header.join(","),
      ordinary,
      row({
        "TCGplayer Id": "C-700",
        "Product Line": "Pokemon",
        "Set Name": "Example Set",
        "Product Name": "Example Card",
        Title: "Example Card graded 10",
        Number: "4/62",
        Condition: "Near Mint",
        "Total Quantity": "1",
        "Add to Quantity": "0",
        "TCG Marketplace Price": "120.00",
        "Photo URL": "https://pictures.example/listing/700.jpg?token=private",
      }),
      row({
        "TCGplayer Id": "C-701",
        "Total Quantity": "",
        "TCG Marketplace Price": "",
        "Photo URL": "not an address",
      }),
      row({ "TCGplayer Id": "C-702", "Total Quantity": "1", "Photo URL": "http://pictures.example/702.jpg" }),
    ].join("\n");
    const read = parseTcgplayerFullExportWithDiagnostics({ csv, surface: "live" }, { maxRecords: 10 });
    expect(read).toMatchObject({
      customListings: [
        {
          externalId: "C-700",
          productLine: "Pokemon",
          setName: "Example Set",
          productName: "Example Card",
          title: "Example Card graded 10",
          number: "4/62",
          conditionText: "Near Mint",
          quantity: 1,
          priceAmountText: "120.00",
          priceAmountMinor: 12_000,
          photoUrl: "https://pictures.example/listing/700.jpg",
          rowNumber: 3,
        },
        { externalId: "C-701", conditionText: null, quantity: null, priceAmountMinor: null, photoUrl: null },
        { externalId: "C-702", quantity: 1, photoUrl: null },
      ],
    });
    // What every reader of the ordinary rows gets is unchanged.
    expect(parseTcgplayerFullExport({ csv, surface: "live" }, { maxRecords: 10 })).not.toHaveProperty("customListings");
  });

  it("refuses an export made entirely of custom listings as empty", () => {
    const csv = [stagedHeader.join(","), "C-12345,Near Mint,1,0,1.00"].join("\n");
    expect(parseTcgplayerFullExport({ csv, surface: "staged" }, { maxRecords: 10 })).toEqual({
      kind: "refused",
      reason: "empty-export",
    });
  });

  it("refuses a later Staged header drift without re-pinning", () => {
    const csv = `${stagedHeader.join(",")}\n90000001,Near Mint,1,0,1.00`;
    expect(
      parseTcgplayerFullExport(
        {
          csv,
          surface: "staged",
          pinnedSchema: {
            connectionId: "connection-synthetic",
            providerKey: "tcgplayer",
            surface: "staged",
            header: ["TCGplayer Id", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"],
            conditionColumn: "absent",
            pinnedFromSnapshotId: "snapshot-synthetic",
            pinnedAt: "2026-09-09T00:00:00Z",
          },
        },
        { maxRecords: 1 },
      ),
    ).toEqual({ kind: "refused", reason: "header-mismatch" });
  });

  it("renders outbound cents canonically", () => {
    expect(formatTcgplayerMinorUnits(0)).toBe("0.00");
    expect(formatTcgplayerMinorUnits(26)).toBe("0.26");
    expect(formatTcgplayerMinorUnits(259)).toBe("2.59");
  });

  it("keeps a syntactically complete export with a missing middle member explicitly unverified", () => {
    const csv = [stagedHeader.join(","), "90000031,Near Mint,1,0,1.00", "90000033,Near Mint,1,0,1.00"].join("\n");
    expect(parseTcgplayerFullExport({ csv, surface: "staged" }, { maxRecords: 2 })).toMatchObject({
      kind: "parsed",
      completeness: "unverified",
      parsedRowCount: 2,
      rows: [{ externalKey: "product:90000031" }, { externalKey: "product:90000033" }],
    });
  });

  it.each([
    [
      "duplicate header",
      "TCGplayer Id,TCGplayer Id,Total Quantity,Add to Quantity,TCG Marketplace Price\n1,1,1,0,1.00",
      "header-duplicate-column",
    ],
    ["missing header", "TCGplayer Id,Total Quantity,Add to Quantity\n1,1,0", "header-missing-required-column"],
    ["wrong width", `${stagedHeader.join(",")}\n1,Near Mint,1,0`, "row-width-mismatch"],
    ["unterminated quote", `${stagedHeader.join(",")}\n1,"Near Mint,1,0,1.00`, "unterminated-quoted-field"],
    ["empty", stagedHeader.join(","), "empty-export"],
    ["bad integer", `${stagedHeader.join(",")}\n1,Near Mint,1.5,0,1.00`, "invalid-integer"],
    [
      "duplicate identity",
      `${stagedHeader.join(",")}\n1,Near Mint,1,0,1.00\n1,Near Mint,2,0,2.00`,
      "duplicate-row-identity",
    ],
  ])("refuses %s with zero partial rows", (_name, csv, reason) => {
    expect(parseTcgplayerFullExport({ csv, surface: "staged" }, { maxRecords: 10 })).toEqual({
      kind: "refused",
      reason,
    });
  });

  it("requires explicit recursively closed limits", () => {
    const malformedLimits = { maxRecords: 1, extra: true };
    expect(
      parseTcgplayerFullExport(
        { csv: `${stagedHeader.join(",")}\n1,Near Mint,1,0,1.00`, surface: "staged" },
        { maxRecords: 0 },
      ),
    ).toEqual({ kind: "refused", reason: "invalid-input" });
    expect(
      parseTcgplayerFullExport(
        { csv: `${stagedHeader.join(",")}\n1,Near Mint,1,0,1.00`, surface: "staged" },
        malformedLimits,
      ),
    ).toEqual({ kind: "refused", reason: "invalid-input" });
  });
});
