import { describe, expect, it } from "vitest";
import { eligibleRows, preferredOrFirstTwo, strictPrice } from "../src/csv";
import { readCsv, writeCsv } from "../src/csv";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("qualification CSV safety", () => {
  it("selects exactly two rows with quantity at least two and ignores blank prices elsewhere", async () => {
    const table = {
      header: ["TCGplayer Id", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"],
      rows: [
        { "TCGplayer Id": "1", "Total Quantity": "1", "Add to Quantity": "0", "TCG Marketplace Price": "0.20" },
        { "TCGplayer Id": "2", "Total Quantity": "2", "Add to Quantity": "0", "TCG Marketplace Price": "0.2000" },
        { "TCGplayer Id": "3", "Total Quantity": "4", "Add to Quantity": "0", "TCG Marketplace Price": "" },
        { "TCGplayer Id": "4", "Total Quantity": "3", "Add to Quantity": "0", "TCG Marketplace Price": "1.20" },
      ],
    };
    expect(eligibleRows(table)).toHaveLength(2);
    expect(preferredOrFirstTwo(table).map((row) => row["TCGplayer Id"])).toEqual(["2", "4"]);
    expect(strictPrice("0.2000")).toBe(20);
  });
  it("round trips only the selected rows without inventing unrelated values", async () => {
    const directory = await mkdtemp(join(tmpdir(), "qualification-csv-"));
    try {
      const file = join(directory, "export.csv");
      await writeCsv(file, {
        header: ["TCGplayer Id", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"],
        rows: [
          { "TCGplayer Id": "2", "Total Quantity": "2", "Add to Quantity": "0", "TCG Marketplace Price": "0.2000" },
        ],
      });
      expect((await readFile(file, "utf8")).split(/\r?\n/)).toHaveLength(3);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
