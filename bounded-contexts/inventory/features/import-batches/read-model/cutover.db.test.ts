import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { module as inventoryModule } from "../../../index";
import { createInventoryServices } from "../../../support/runtime-support/services";
import { activateCutoverBaseline, verifyCutoverShadow } from "./cutover";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_cutover_db" as AccountId;
const runId = "00000000-0000-0000-0000-000000000001";
const replacementRunId = "00000000-0000-0000-0000-000000000002";

// Activation refuses an export older than 24 hours, so these times follow the clock.
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
const exportedAt = hoursAgo(5);
const replacementExportedAt = hoursAgo(4);
const stoppedAt = hoursAgo(3);
const shadowCapturedAt = hoursAgo(2);

describeDb("inventory cutover baseline and shadow fence", () => {
  let db: PgTransactionalPool;

  // One complete export. Like the stock it is compared with, it holds three units in Main and two in Backstock.
  async function stageRun(run: string, asOf: string) {
    await db.query(
      `INSERT INTO inventory_switch_runs(account_id,run_id,source,as_of,parts,expected,staged,received)
       VALUES ($1,$2,'legacy',$3,1,2,2,1)`,
      [accountId, run, asOf],
    );
    await db.query("INSERT INTO inventory_switch_parts(account_id,run_id,part,digest) VALUES($1,$2,1,$3)", [
      accountId,
      run,
      "a".repeat(64),
    ]);
    for (const [location, quantity] of [
      ["Main", 3],
      ["Backstock", 2],
    ] as const) {
      const id = `stock_${location}_${run}`;
      const facts = {
        kind: "stock",
        id,
        revision: 1,
        sku: "SKU-CUTOVER",
        location,
        game: "Pokemon",
        form: "Raw",
        language: "English",
        currency: "USD",
        quantity,
        price: "1.00",
        sourceCard: null,
      };
      await db.query(
        `INSERT INTO inventory_switch_revisions(account_id,source,kind,record_id,revision,digest,facts)
         VALUES($1,'legacy','stock',$2,1,$3,$4)`,
        [accountId, id, "b".repeat(64), JSON.stringify(facts)],
      );
      await db.query(
        `INSERT INTO inventory_switch_members(account_id,run_id,part,source,kind,record_id,revision)
         VALUES($1,$2,1,'legacy','stock',$3,1)`,
        [accountId, run, id],
      );
    }
  }

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "inventory_cutover");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    db = createMultiContextTestPools(urls).inventory;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ inventory: db });
    await bootstrapContextDatabase(inventoryModule, db);
    await db.query(`INSERT INTO inventory_catalog_items(catalog_item_id,status) VALUES ('cat_cutover','active')`);
    await db.query(
      `INSERT INTO inventory_storage_locations(storage_location_id,account_id,name,ship_from_code)
       VALUES ('loc_cutover',$1,'Main','MAIN'),('loc_cutover_2',$1,'Backstock','MAIN')`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_items(item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity)
       VALUES ('item_cutover_a',$1,'cat_cutover','product_cutover','loc_cutover',3),
              ('item_cutover_b',$1,'cat_cutover','product_cutover','loc_cutover_2',2)`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_import_account_sku_mappings(mapping_id,account_id,seller_sku,normalized_seller_sku,catalog_item_id,selected_options,created_at,updated_at)
       VALUES ('map_cutover',$1,'SKU-CUTOVER','sku-cutover','cat_cutover','[]',now(),now()),
              ('map_cutover_alias',$1,'SKU-ALIAS','sku-alias','cat_cutover','[]',now(),now())`,
      [accountId],
    );
    await stageRun(runId, exportedAt);
  });
  afterAll(async () => {
    if (db) await closeMultiContextTestPools({ inventory: db });
  });

  it("refuses missing stop confirmation and activates idempotently", async () => {
    await expect(
      activateCutoverBaseline(db, {
        accountId,
        runId: "00000000-0000-0000-0000-000000000001",
        oldWriterStopped: false,
      }),
    ).rejects.toMatchObject({ reason: "old-writer-not-stopped" });
    const baseline = await activateCutoverBaseline(db, {
      accountId,
      runId: "00000000-0000-0000-0000-000000000001",
      oldWriterStopped: true,
      stoppedAt,
    });
    await expect(
      activateCutoverBaseline(db, {
        accountId,
        runId: "00000000-0000-0000-0000-000000000001",
        oldWriterStopped: true,
      }),
    ).resolves.toMatchObject({ baselineId: baseline.baselineId, status: "awaiting-shadow" });
    await expect(
      db.query("SELECT total_quantity FROM inventory_items WHERE item_id='item_cutover_a'"),
    ).resolves.toMatchObject({
      rows: [{ total_quantity: 3 }],
    });
  });

  it("requires a post-stop complete shadow and aggregates stock across locations", async () => {
    await activateCutoverBaseline(db, {
      accountId,
      runId: "00000000-0000-0000-0000-000000000001",
      oldWriterStopped: true,
      stoppedAt,
    });
    await db.query(
      `INSERT INTO inventory_import_batches(batch_id,account_id,status,source_key,total_count,accepted_count,rejected_count,created_at,updated_at)
       VALUES('batch_cutover',$1,'accepted','tcgplayer-live',1,1,0,now(),now())`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_import_batch_rows(row_id,batch_id,row_number,status,total_quantity,seller_sku,created_at,updated_at)
       VALUES('row_cutover','batch_cutover',1,'accepted',5,'SKU-CUTOVER',now(),now())`,
    );
    await db.query(
      `INSERT INTO inventory_import_connector_shadows(batch_id,account_id,provider_key,connection_id,snapshot_id,export_sequence,job_id,input_id,captured_at)
       VALUES('batch_cutover',$1,'tcgplayer','connection_cutover','snapshot_cutover',1,'job_cutover','input_cutover',$2)`,
      [accountId, shadowCapturedAt],
    );
    await expect(verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover" })).resolves.toMatchObject({
      status: "active",
    });
    await expect(verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover" })).resolves.toMatchObject({
      status: "active",
    });
  });

  it("refuses a shadow captured before the stop and an incomplete shadow", async () => {
    await activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true, stoppedAt });
    await db.query(
      `INSERT INTO inventory_import_batches(batch_id,account_id,status,source_key,total_count,accepted_count,rejected_count,created_at,updated_at)
       VALUES('batch_cutover_early',$1,'accepted','tcgplayer-live',1,0,1,now(),now())`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_import_connector_shadows(batch_id,account_id,provider_key,connection_id,snapshot_id,export_sequence,job_id,input_id,captured_at)
       VALUES('batch_cutover_early',$1,'tcgplayer','connection_cutover','snapshot_cutover_early',1,'job_cutover_early','input_cutover_early',$2)`,
      [accountId, exportedAt],
    );
    await expect(verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover_early" })).rejects.toMatchObject({
      reason: "shadow-stale",
    });
    await db.query(
      "UPDATE inventory_import_connector_shadows SET captured_at=$1 WHERE batch_id='batch_cutover_early'",
      [shadowCapturedAt],
    );
    await expect(verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover_early" })).rejects.toMatchObject({
      reason: "shadow-incomplete",
    });
  });

  it.each([
    ["after", 700, "active"],
    ["at", 300, "awaiting-shadow"],
    ["before", 100, "awaiting-shadow"],
  ])("takes an export captured %s the stop within the same second by its time", async (_name, capturedMs, status) => {
    const second = Math.floor(Date.parse(stoppedAt) / 1000) * 1000;
    await activateCutoverBaseline(db, {
      accountId,
      runId,
      oldWriterStopped: true,
      stoppedAt: new Date(second + 300).toISOString(),
    });
    await db.query(
      `INSERT INTO inventory_import_batches(batch_id,account_id,status,source_key,total_count,accepted_count,rejected_count,created_at,updated_at)
       VALUES('batch_cutover_second',$1,'accepted','tcgplayer-live',1,1,0,now(),now())`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_import_batch_rows(row_id,batch_id,row_number,status,total_quantity,seller_sku,created_at,updated_at)
       VALUES('row_cutover_second','batch_cutover_second',1,'accepted',5,'SKU-CUTOVER',now(),now())`,
    );
    await db.query(
      `INSERT INTO inventory_import_connector_shadows(batch_id,account_id,provider_key,connection_id,snapshot_id,export_sequence,job_id,input_id,captured_at)
       VALUES('batch_cutover_second',$1,'tcgplayer','connection_cutover','snapshot_cutover_second',1,'job_cutover_second','input_cutover_second',$2)`,
      [accountId, new Date(second + capturedMs).toISOString()],
    );
    const verified = verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover_second" });
    if (status === "active") await expect(verified).resolves.toMatchObject({ status });
    else await expect(verified).rejects.toMatchObject({ reason: "shadow-stale" });
  });

  it("calls a row without a seller SKU or product unresolved, not a duplicate", async () => {
    await activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true, stoppedAt });
    await db.query(
      `INSERT INTO inventory_import_batches(batch_id,account_id,status,source_key,total_count,accepted_count,rejected_count,created_at,updated_at)
       VALUES('batch_cutover_unnamed',$1,'accepted','tcgplayer-live',2,2,0,now(),now())`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_import_batch_rows(row_id,batch_id,row_number,status,total_quantity,seller_sku,raw_row,created_at,updated_at)
       VALUES('row_cutover_named','batch_cutover_unnamed',1,'accepted',5,'SKU-CUTOVER','{}',now(),now()),
             ('row_cutover_unnamed','batch_cutover_unnamed',2,'accepted',1,NULL,'{"tcgplayerSku":"7001009"}',now(),now())`,
    );
    await db.query(
      `INSERT INTO inventory_import_connector_shadows(batch_id,account_id,provider_key,connection_id,snapshot_id,export_sequence,job_id,input_id,captured_at)
       VALUES('batch_cutover_unnamed',$1,'tcgplayer','connection_cutover','snapshot_cutover_unnamed',1,'job_cutover_unnamed','input_cutover_unnamed',$2)`,
      [accountId, shadowCapturedAt],
    );
    await expect(verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover_unnamed" })).rejects.toMatchObject({
      reason: "shadow-drift",
      drift: [{ reason: "unresolved", sku: "7001009" }],
    });
  });

  describe("with a Live export from the seller's connector", () => {
    const header = [
      "TCGplayer Id",
      "Product Line",
      "Set Name",
      "Product Name",
      "Title",
      "Number",
      "Rarity",
      "Condition",
      "TCG Market Price",
      "TCG Direct Low",
      "TCG Low Price With Shipping",
      "TCG Low Price",
      "Total Quantity",
      "Add to Quantity",
      "TCG Marketplace Price",
      "Photo URL",
    ];

    beforeEach(async () => {
      await db.query("UPDATE inventory_items SET product_id='cat_cutover::' WHERE account_id=$1", [accountId]);
      await db.query(`INSERT INTO inventory_catalog_items(catalog_item_id,status) VALUES ('cat_unstocked','active')`);
      await db.query(
        `INSERT INTO inventory_catalog_external_product_references(provider_key,external_key,catalog_item_id)
         VALUES ('tcgplayer','sku:7001001','cat_cutover'),('tcgplayer','sku:7001002','cat_cutover'),
                ('tcgplayer','sku:7001003','cat_unstocked')`,
      );
      await activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true, stoppedAt });
    });

    /** Checks an export of these TCGplayer SKUs and quantities as the import worker does. */
    async function checkExport(listings: readonly (readonly [sku: string, quantity: number])[]) {
      const { importBatches } = createInventoryServices(db);
      const { batchId } = await importBatches.ingestConnectorLiveSnapshot({
        accountId,
        connectionId: "connection_cutover",
        snapshotId: "snapshot_cutover_live",
        exportSequence: "1",
        capturedAt: shadowCapturedAt,
        contentSha256: "c".repeat(64),
        rows: listings.map(([sku, quantity], index) => {
          const values: Record<string, string> = {
            "TCGplayer Id": sku,
            "Product Line": "Pokemon",
            "Product Name": "Synthetic card",
            Condition: "Near Mint",
            "Total Quantity": String(quantity),
            "Add to Quantity": "0",
            "TCG Marketplace Price": "1.25",
          };
          return {
            rowNumber: index + 2,
            values: Object.fromEntries(header.map((column) => [column, values[column] ?? ""])),
          };
        }),
      });
      const claim = { claimOwnerId: "cutover-worker-synthetic", claimTtlMs: 30_000 };
      while ((await importBatches.processNextImportBatchJob(claim)) > 0);
      const batch = await importBatches.getBatch(batchId, accountId);
      expect(batch!.rows.map((row) => [row.status, row.validation_errors])).toEqual(
        listings.map(() => ["accepted", []]),
      );
      const baseline = await db.query<{ status: string; drift: unknown }>(
        "SELECT status,drift FROM inventory_switch_cutover_baselines WHERE account_id=$1",
        [accountId],
      );
      return baseline.rows[0];
    }

    it("releases the hold when every listing has the stock Inventory has", async () => {
      expect(await checkExport([["7001001", 5]])).toEqual({ status: "active", drift: null });
    });

    /** The check's rows have all ended, but the job itself is still open and nothing was compared. */
    async function reopenCheck() {
      await db.query(
        `UPDATE inventory_import_batch_jobs
         SET status='queued',completed_at=NULL,next_eligible_at=now() WHERE job_kind LIKE '%shadow%'`,
      );
      await db.query(
        `UPDATE inventory_switch_cutover_baselines
         SET status='awaiting-shadow',shadow_batch_id=NULL,shadow_verified_at=NULL,drift=NULL WHERE account_id=$1`,
        [accountId],
      );
      const { importBatches } = createInventoryServices(db);
      expect(
        await importBatches.processNextImportBatchJob({ claimOwnerId: "cutover-worker-next", claimTtlMs: 30_000 }),
      ).toBe(1);
      const ended = await db.query(
        `SELECT job.status AS job,baseline.status AS baseline,baseline.drift
         FROM inventory_import_batch_jobs AS job, inventory_switch_cutover_baselines AS baseline
         WHERE baseline.account_id=$1`,
        [accountId],
      );
      return ended.rows;
    }

    it("compares an export whose check is ended by a later look", async () => {
      await checkExport([["7001001", 5]]);
      expect(await reopenCheck()).toEqual([{ job: "completed", baseline: "active", drift: null }]);
    });

    it("keeps the hold when a later look ends the check of an export that differs", async () => {
      await checkExport([["7001001", 4]]);
      expect(await reopenCheck()).toEqual([
        {
          job: "completed",
          baseline: "awaiting-shadow",
          drift: [{ reason: "quantity", sku: "7001001", expected: 5, available: 4 }],
        },
      ]);
    });

    it.each<[string, readonly (readonly [string, number])[], unknown]>([
      ["another quantity", [["7001001", 4]], [{ reason: "quantity", sku: "7001001", expected: 5, available: 4 }]],
      [
        "a listing of an item without stock",
        [
          ["7001001", 5],
          ["7001003", 1],
        ],
        [{ reason: "unresolved", sku: "7001003" }],
      ],
      [
        "two listings of the same stock",
        [
          ["7001001", 5],
          ["7001002", 0],
        ],
        [{ reason: "duplicate", sku: "7001002" }],
      ],
      [
        "no listing of stock it has",
        [["7001003", 0]],
        [
          { reason: "missing", sku: "SKU-ALIAS" },
          { reason: "missing", sku: "SKU-ALIAS" },
        ],
      ],
    ])("keeps the hold and names the listing for %s", async (_name, listings, drift) => {
      expect(await checkExport(listings)).toEqual({ status: "awaiting-shadow", drift });
    });
  });

  it("refuses a stale selected run and a stock difference", async () => {
    await db.query("UPDATE inventory_switch_runs SET touched_at=$3 WHERE account_id=$1 AND run_id=$2", [
      accountId,
      runId,
      exportedAt,
    ]);
    await stageRun(replacementRunId, replacementExportedAt);
    await expect(activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true })).rejects.toMatchObject({
      reason: "run-stale",
    });
    await db.query("DELETE FROM inventory_switch_runs WHERE account_id=$1 AND run_id=$2", [
      accountId,
      replacementRunId,
    ]);
    await db.query(
      "UPDATE inventory_switch_revisions SET facts = jsonb_set(facts, '{quantity}', '4') WHERE account_id=$1",
      [accountId],
    );
    await expect(activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true })).rejects.toMatchObject({
      reason: "stock-differences",
    });
  });

  it("refuses an export older than a day", async () => {
    const setExportAge = (hours: number) =>
      db.query("UPDATE inventory_switch_runs SET as_of=$2 WHERE account_id=$1", [accountId, hoursAgo(hours)]);
    await setExportAge(25);
    await expect(activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true })).rejects.toMatchObject({
      reason: "run-stale",
    });
    await setExportAge(23);
    await expect(activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true })).resolves.toMatchObject({
      status: "awaiting-shadow",
    });
  });

  it("replaces an awaiting baseline, then refuses replacement after activation", async () => {
    await activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true });
    await stageRun(replacementRunId, replacementExportedAt);
    const replacement = await activateCutoverBaseline(db, {
      accountId,
      runId: replacementRunId,
      oldWriterStopped: true,
      stoppedAt,
    });
    expect(replacement).toMatchObject({ runId: replacementRunId, status: "awaiting-shadow" });
    await db.query(
      `INSERT INTO inventory_import_batches(batch_id,account_id,status,source_key,total_count,accepted_count,rejected_count,created_at,updated_at)
       VALUES('batch_cutover_replaced',$1,'accepted','tcgplayer-live',1,1,0,now(),now())`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_import_batch_rows(row_id,batch_id,row_number,status,total_quantity,seller_sku,created_at,updated_at)
       VALUES('row_cutover_replaced','batch_cutover_replaced',1,'accepted',5,'SKU-CUTOVER',now(),now())`,
    );
    await db.query(
      `INSERT INTO inventory_import_connector_shadows(batch_id,account_id,provider_key,connection_id,snapshot_id,export_sequence,job_id,input_id,captured_at)
       VALUES('batch_cutover_replaced',$1,'tcgplayer','connection_cutover','snapshot_cutover_replaced',1,'job_cutover_replaced','input_cutover_replaced',$2)`,
      [accountId, shadowCapturedAt],
    );
    await expect(
      verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover_replaced" }),
    ).resolves.toMatchObject({
      status: "active",
    });
    await expect(activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true })).rejects.toMatchObject({
      reason: "baseline-exists",
    });
  });

  it("accepts a sale absorbed after the old writer stops", async () => {
    await activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true, stoppedAt });
    await db.query("UPDATE inventory_items SET total_quantity=2 WHERE account_id=$1 AND item_id='item_cutover_a'", [
      accountId,
    ]);
    await db.query(
      `INSERT INTO inventory_import_batches(batch_id,account_id,status,source_key,total_count,accepted_count,rejected_count,created_at,updated_at)
       VALUES('batch_cutover_sale',$1,'accepted','tcgplayer-live',1,1,0,now(),now())`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_import_batch_rows(row_id,batch_id,row_number,status,total_quantity,seller_sku,created_at,updated_at)
       VALUES('row_cutover_sale','batch_cutover_sale',1,'accepted',4,'SKU-CUTOVER',now(),now())`,
    );
    await db.query(
      `INSERT INTO inventory_import_connector_shadows(batch_id,account_id,provider_key,connection_id,snapshot_id,export_sequence,job_id,input_id,captured_at)
       VALUES('batch_cutover_sale',$1,'tcgplayer','connection_cutover','snapshot_cutover_sale',2,'job_cutover_sale','input_cutover_sale',$2)`,
      [accountId, shadowCapturedAt],
    );
    await expect(verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover_sale" })).resolves.toMatchObject({
      status: "active",
    });
  });

  it("treats zero stock as parity and keeps sellers isolated", async () => {
    await db.query("UPDATE inventory_items SET total_quantity=0 WHERE account_id=$1", [accountId]);
    await db.query(
      "UPDATE inventory_switch_revisions SET facts = jsonb_set(facts, '{quantity}', '0') WHERE account_id=$1",
      [accountId],
    );
    await activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true, stoppedAt });
    await db.query(
      `INSERT INTO inventory_import_batches(batch_id,account_id,status,source_key,total_count,accepted_count,rejected_count,created_at,updated_at)
       VALUES('batch_cutover_zero',$1,'accepted','tcgplayer-live',1,1,0,now(),now())`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_import_batch_rows(row_id,batch_id,row_number,status,total_quantity,seller_sku,created_at,updated_at)
       VALUES('row_cutover_zero','batch_cutover_zero',1,'accepted',0,'SKU-NOT-MAPPED',now(),now())`,
    );
    await db.query(
      `INSERT INTO inventory_import_connector_shadows(batch_id,account_id,provider_key,connection_id,snapshot_id,export_sequence,job_id,input_id,captured_at)
       VALUES('batch_cutover_zero',$1,'tcgplayer','connection_cutover','snapshot_cutover_zero',2,'job_cutover_zero','input_cutover_zero',$2)`,
      [accountId, shadowCapturedAt],
    );
    await expect(verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover_zero" })).resolves.toMatchObject({
      status: "active",
    });
    await expect(
      activateCutoverBaseline(db, { accountId: "acc_other_seller", runId, oldWriterStopped: true }),
    ).rejects.toMatchObject({ reason: "run-incomplete" });
    await expect(
      db.query("SELECT status FROM inventory_switch_cutover_baselines WHERE account_id=$1", [accountId]),
    ).resolves.toMatchObject({ rows: [{ status: "active" }] });
  });

  it("does not count an alias twice and rejects two shadow rows for one holding", async () => {
    await activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true, stoppedAt });
    await db.query(
      `INSERT INTO inventory_import_batches(batch_id,account_id,status,source_key,total_count,accepted_count,rejected_count,created_at,updated_at)
       VALUES('batch_cutover_alias',$1,'accepted','tcgplayer-live',1,1,0,now(),now())`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_import_batch_rows(row_id,batch_id,row_number,status,total_quantity,seller_sku,created_at,updated_at)
       VALUES('row_cutover_alias','batch_cutover_alias',1,'accepted',5,'SKU-ALIAS',now(),now())`,
    );
    await db.query(
      `INSERT INTO inventory_import_connector_shadows(batch_id,account_id,provider_key,connection_id,snapshot_id,export_sequence,job_id,input_id,captured_at)
       VALUES('batch_cutover_alias',$1,'tcgplayer','connection_cutover','snapshot_cutover_alias',2,'job_cutover_alias','input_cutover_alias',$2)`,
      [accountId, shadowCapturedAt],
    );
    await expect(verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover_alias" })).resolves.toMatchObject({
      status: "active",
    });
    await db.query(
      "UPDATE inventory_switch_cutover_baselines SET status='awaiting-shadow',shadow_batch_id=NULL WHERE account_id=$1",
      [accountId],
    );
    await db.query(
      "UPDATE inventory_import_batches SET total_count=2,accepted_count=2 WHERE batch_id='batch_cutover_alias'",
    );
    await db.query(
      `INSERT INTO inventory_import_batch_rows(row_id,batch_id,row_number,status,total_quantity,seller_sku,created_at,updated_at)
       VALUES('row_cutover_alias_2','batch_cutover_alias',2,'accepted',0,'SKU-CUTOVER',now(),now())`,
    );
    await expect(verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover_alias" })).rejects.toMatchObject({
      reason: "shadow-drift",
    });
  });

  it("persists a listing difference for the automatic Live completion", async () => {
    await activateCutoverBaseline(db, { accountId, runId, oldWriterStopped: true, stoppedAt });
    await db.query(
      `INSERT INTO inventory_import_batches(batch_id,account_id,status,source_key,total_count,accepted_count,rejected_count,created_at,updated_at)
       VALUES('batch_cutover_drift',$1,'accepted','tcgplayer-live',1,1,0,now(),now())`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_import_batch_rows(row_id,batch_id,row_number,status,total_quantity,seller_sku,created_at,updated_at)
       VALUES('row_cutover_drift','batch_cutover_drift',1,'accepted',4,'SKU-CUTOVER',now(),now())`,
    );
    await db.query(
      `INSERT INTO inventory_import_connector_shadows(batch_id,account_id,provider_key,connection_id,snapshot_id,export_sequence,job_id,input_id,captured_at)
       VALUES('batch_cutover_drift',$1,'tcgplayer','connection_cutover','snapshot_cutover_drift',2,'job_cutover_drift','input_cutover_drift',$2)`,
      [accountId, shadowCapturedAt],
    );
    await expect(verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover_drift" })).rejects.toMatchObject({
      reason: "shadow-drift",
    });
    await expect(
      db.query<{ status: string; drift: Array<{ sku: string }> }>(
        "SELECT status,drift FROM inventory_switch_cutover_baselines WHERE account_id=$1",
        [accountId],
      ),
    ).resolves.toMatchObject({ rows: [{ status: "awaiting-shadow", drift: [{ sku: "sku-cutover" }] }] });
  });
});
