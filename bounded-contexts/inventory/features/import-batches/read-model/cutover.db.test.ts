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
import { activateCutoverBaseline, verifyCutoverShadow } from "./cutover";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_cutover_db" as AccountId;

describeDb("inventory cutover baseline and shadow fence", () => {
  let db: PgTransactionalPool;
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
       VALUES ('map_cutover',$1,'SKU-CUTOVER','sku-cutover','cat_cutover','[]',now(),now())`,
      [accountId],
    );
    const facts = {
      kind: "stock",
      id: "stock_cutover",
      revision: 1,
      sku: "SKU-CUTOVER",
      location: "Main",
      game: "Pokemon",
      form: "Raw",
      language: "English",
      currency: "USD",
      quantity: 5,
      price: "1.00",
      sourceCard: null,
    };
    await db.query(
      `INSERT INTO inventory_switch_runs(account_id,run_id,source,as_of,parts,expected,staged,received)
       VALUES ($1,'00000000-0000-0000-0000-000000000001','legacy','2026-12-17T12:00:00Z',1,1,1,1)`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_switch_parts(account_id,run_id,part,digest) VALUES($1,'00000000-0000-0000-0000-000000000001',1,$2)`,
      [accountId, "a".repeat(64)],
    );
    await db.query(
      `INSERT INTO inventory_switch_revisions(account_id,source,kind,record_id,revision,digest,facts)
       VALUES($1,'legacy','stock','stock_cutover',1,$2,$3)`,
      [accountId, "b".repeat(64), JSON.stringify(facts)],
    );
    await db.query(
      `INSERT INTO inventory_switch_members(account_id,run_id,part,source,kind,record_id,revision)
       VALUES($1,'00000000-0000-0000-0000-000000000001',1,'legacy','stock','stock_cutover',1)`,
      [accountId],
    );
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
      stoppedAt: "2026-12-17T13:00:00Z",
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
      stoppedAt: "2026-12-17T13:00:00Z",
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
       VALUES('batch_cutover',$1,'tcgplayer','connection_cutover','snapshot_cutover',1,'job_cutover','input_cutover','2026-12-17T14:00:00Z')`,
      [accountId],
    );
    await expect(verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover" })).resolves.toMatchObject({
      status: "active",
    });
    await expect(verifyCutoverShadow(db, { accountId, shadowBatchId: "batch_cutover" })).resolves.toMatchObject({
      status: "active",
    });
  });
});
