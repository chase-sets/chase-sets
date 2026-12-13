import { describe, expect, it } from "vitest";
import type { BcSchemaMigrationClient } from "@chase-sets/bounded-context-module";
import { contractInventoryImportSources } from "./source-migration";
import { prepareInventoryImportLegacySnapshot, prepareInventoryImportSnapshot } from "./safe-snapshot";

type Page = readonly [RegExp, readonly Record<string, unknown>[]];

function migrationClient(pages: readonly Page[] = []) {
  const statements: string[] = [];
  const updates: (readonly unknown[])[] = [];
  const served = new Set<Page>();
  const db: BcSchemaMigrationClient = {
    query: async <Row>(sql: string, params: readonly unknown[] = []) => {
      statements.push(sql.replace(/\s+/g, " ").trim());
      if (/^UPDATE /i.test(sql.trim())) updates.push(params);
      const page = pages.find((candidate) => candidate[0].test(sql) && !served.has(candidate));
      if (page) served.add(page);
      return { rows: (page?.[1] ?? []) as Row[] };
    },
  };
  return { db, statements, updates };
}

describe("contractInventoryImportSources", () => {
  const live = {
    accountId: "acc_safe_synthetic",
    sourceKey: "tcgplayer-csv",
    csvText: "TCGplayer Id,Total Quantity,Add to Quantity\n12345,4,-2",
  } as const;
  const rawRow = { "TCGplayer Id": "12345", "Total Quantity": "4", "Add to Quantity": "-2" };
  const oldReference = {
    providerKey: "tcgplayer",
    externalKey: "product:12345",
    displayName: null,
    targetIntent: "catalog-item-reference",
  } as const;
  // The old adapter had already aliased the SKU to a product and derived a listing cap.
  const oldNormalized = [
    {
      rowNumber: 2,
      rawRow,
      values: { tcgplayerSku: "", tcgplayerProductId: "12345", totalQuantity: "4", listingQuantityCap: "4" },
      externalReference: oldReference,
      externalReferences: [oldReference],
      selectedOptionCandidates: [],
      rowFingerprint: "tcgplayer-csv|2|tcgplayer:product:12345:catalog-item-reference||||4|||",
    },
  ] as const;

  it.each(["add", undefined, "replace"] as const)("isolates obsolete Live mappings with %s intent", (quantityMode) => {
    expect(() =>
      prepareInventoryImportLegacySnapshot({ ...live, quantityMode, csvText: undefined }, oldNormalized),
    ).toThrow("Legacy TCGplayer Live mapping requires reconciliation.");
  });

  it("preserves Live evidence in historical rows, job results and event snapshots without inferring a job mode", async () => {
    const record = { source_key: live.sourceKey, raw_row: rawRow };
    const { db, updates } = migrationClient([
      [
        /FROM inventory_import_batch_rows AS row/,
        [{ ...record, row_id: "row", account_id: live.accountId, row_number: 2 }],
      ],
      [/SELECT job_id, result/, [{ job_id: "job", result: record }]],
      [/SELECT sequence, snapshot/, [{ sequence: 1, snapshot: record }]],
    ]);
    await contractInventoryImportSources(db);
    const evidence = prepareInventoryImportSnapshot(live).rows[0].rawRow;
    const retained = { source_key: live.sourceKey, raw_row: evidence };
    expect(updates.map((params) => JSON.parse(String(params.at(-1))))).toEqual([evidence, retained, retained]);
  });

  it("isolates an invalid Live delta without aborting the contraction", async () => {
    const { db, statements, updates } = migrationClient([
      [/SELECT input_id, account_id/, [{ input_id: "bad", account_id: live.accountId }]],
      [
        /SELECT to_jsonb\(input\) AS legacy/,
        [
          {
            legacy: {
              source_key: live.sourceKey,
              quantity_mode: "replace",
              csv_text: live.csvText.replace("-2", "bad"),
            },
          },
        ],
      ],
    ]);
    await contractInventoryImportSources(db);
    expect(updates).toEqual([["bad", live.accountId]]);
    expect(statements).toContainEqual(expect.stringContaining("ROLLBACK TO SAVEPOINT"));
    expect(statements).toContainEqual(expect.stringContaining("import_job_failed_reconciliation_required"));
    expect(statements).toContainEqual(expect.stringContaining("SELECT job_id, result"));
  });

  it.each(["add", undefined] as const)("refuses legacy Live jobs with %s quantity mode", (quantityMode) => {
    expect(() => prepareInventoryImportLegacySnapshot({ ...live, quantityMode })).toThrow(
      "TCGplayer Live snapshots require a separate replace import.",
    );
    const normalized = prepareInventoryImportSnapshot(live).rows;
    expect(() => prepareInventoryImportLegacySnapshot({ ...live, quantityMode }, normalized)).toThrow(
      "TCGplayer Live snapshots require a separate replace import.",
    );
  });

  it("preserves an explicit replace intent for a legacy Live job", () => {
    expect(prepareInventoryImportLegacySnapshot({ ...live, quantityMode: "replace" })).toMatchObject({
      header: { quantityMode: "replace" },
      rows: [{ values: { tcgplayerSku: "12345", totalQuantity: "4", pendingQuantityDelta: "-2" } }],
    });
  });

  it("takes every cutover lock before any read and leaves the transaction to the migration runner", async () => {
    const { db, statements } = migrationClient();

    await contractInventoryImportSources(db);

    expect(statements.slice(0, 4)).toEqual([
      "SELECT pg_advisory_xact_lock(hashtextextended('inventory-import-source-cutover/v1', 0))",
      "SET LOCAL lock_timeout = '5s'",
      "LOCK TABLE inventory_import_batch_job_inputs, inventory_import_batches IN ACCESS EXCLUSIVE MODE",
      "LOCK TABLE inventory_import_batch_jobs, inventory_import_batch_rows, inventory_import_batch_job_events IN SHARE ROW EXCLUSIVE MODE",
    ]);
    expect(statements.slice(4).filter((sql) => /\bLOCK\b|lock_timeout|pg_advisory/i.test(sql))).toEqual([]);
    expect(
      statements.filter((sql) =>
        /^(?:BEGIN|COMMIT|ROLLBACK)\b|CONCURRENTLY|information_schema|_source_contracted/i.test(sql),
      ),
    ).toEqual([]);
  });

  it("leaves already-safe retained rows and results unwritten", async () => {
    // A floor-era TCGplayer row: re-normalizing it through its adapter would blank the derived rowNote.
    const rawRow = prepareInventoryImportSnapshot({
      accountId: "acc_safe_synthetic",
      sourceKey: "tcgplayer-csv",
      csvText:
        "TCGplayer Id,Product Line,Set Name,Product Name,Condition,Total Quantity,Add to Quantity,TCG Marketplace Price\n" +
        "9846,Pokemon,Base,Pikachu,Near Mint,3,0,1.50",
    }).rows[0].rawRow;
    expect(rawRow.rowNote).toBe("Pikachu | Base | Near Mint");
    const { db, statements } = migrationClient([
      [
        /FROM inventory_import_batch_rows AS row/,
        [
          {
            row_id: "imr_safe_synthetic",
            account_id: "acc_safe_synthetic",
            source_key: "tcgplayer-csv",
            row_number: 2,
            raw_row: rawRow,
          },
        ],
      ],
      [
        /SELECT job_id, result/,
        [
          { job_id: "job_safe_synthetic", result: { source_key: "tcgplayer-csv", raw_row: rawRow } },
          { job_id: "job_unset_synthetic", result: null },
        ],
      ],
    ]);

    await contractInventoryImportSources(db);

    expect(statements.filter((sql) => sql.startsWith("UPDATE"))).toEqual([]);
  });
});
