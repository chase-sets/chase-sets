import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as inventoryModule } from "../../../index";
import { activateCutoverBaseline } from "./cutover";
import { ledgerSummary } from "./ledger";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for switching tools DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_switch_cost";
const largeRun = "00000000-0000-0000-0000-000000000001";
const CARDS = 1_500;

type PlanNode = Readonly<{
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Join Filter"?: number;
  Plans?: readonly PlanNode[];
}>;

/** Every row each step of a plan produced or looked at and dropped. */
const handledRows = (node: PlanNode): number =>
  (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Join Filter"] ?? 0)) *
    node["Actual Loops"] +
  (node.Plans ?? []).reduce((sum, child) => sum + handledRows(child), 0);

describeDb("reading a large stock file before PostgreSQL has counted it", () => {
  let db: PgTransactionalPool;

  /** One finished file with a stock record and an order for each card. */
  async function stageRun(account: string, runId: string, cards: number) {
    await db.query(
      `INSERT INTO inventory_switch_runs(account_id,run_id,source,as_of,parts,expected,staged,received,touched_at)
       VALUES ($1,$2,'legacy',now()-interval '1 hour',1,$3,$3,1,now())`,
      [account, runId, cards * 2],
    );
    await db.query("INSERT INTO inventory_switch_parts VALUES($1,$2,1,$3)", [account, runId, "a".repeat(64)]);
    await db.query(
      `WITH saved AS (
         INSERT INTO inventory_switch_revisions(account_id,source,kind,record_id,revision,digest,facts)
         SELECT $1,'legacy',kind,'record-'||n,1,md5(kind||n)||md5(n::text),
           jsonb_build_object('kind',kind,'id',n::text,'revision',1,'sku','SKU-'||n,'location','Main','game','Pokemon',
             'form','Raw','language','English','currency','USD','quantity',1+n%4,'price','1.00','cost',NULL)
         FROM generate_series(1,$3::int) n, unnest(ARRAY['stock','order']) kind
         RETURNING kind,record_id,revision
       ) INSERT INTO inventory_switch_members(account_id,run_id,part,source,kind,record_id,revision)
         SELECT $1,$2,1,'legacy',kind,record_id,revision FROM saved`,
      [account, runId, cards],
    );
  }

  /** Counts the rows every read of the file handles, and answers each with its real rows. */
  function counted() {
    const reads: number[] = [];
    const client: PgQueryable = {
      query: async <Row>(sql: string, values?: readonly unknown[]) => {
        if (sql.includes("inventory_switch_members")) {
          const { rows } = await db.query<{ "QUERY PLAN": readonly { Plan: PlanNode }[] }>(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
            values,
          );
          reads.push(handledRows(rows[0]!["QUERY PLAN"][0]!.Plan));
        }
        return db.query<Row>(sql, values);
      },
    };
    return { client, reads };
  }

  const read = (client: PgQueryable) => ledgerSummary(client, accountId, largeRun, 0, 0, { readOnly: false });
  const activate = async (client: PgQueryable) => {
    const { digest } = await activateCutoverBaseline(client, { accountId, runId: largeRun, oldWriterStopped: true });
    await db.query("DELETE FROM inventory_switch_cutover_baselines");
    return digest;
  };

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "switching_tools_cost");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    db = createMultiContextTestPools(urls).inventory;
  });
  afterAll(async () => {
    if (db) await closeMultiContextTestPools({ inventory: db });
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ inventory: db });
    await bootstrapContextDatabase(inventoryModule, db);
    await db.query(
      `INSERT INTO inventory_storage_locations(storage_location_id,account_id,name,ship_from_code)
       VALUES ('loc_main',$1,'Main','MAIN')`,
      [accountId],
    );
    await db.query(
      "INSERT INTO inventory_catalog_items(catalog_item_id,status) SELECT 'cat_'||n,'active' FROM generate_series(1,$1::int) n",
      [CARDS],
    );
    await db.query(
      `INSERT INTO inventory_items(item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity)
       SELECT 'item_'||n,$1,'cat_'||n,'product_'||n,'loc_main',1+n%4 FROM generate_series(1,$2::int) n`,
      [accountId, CARDS],
    );
    await db.query(
      `INSERT INTO inventory_import_account_sku_mappings(mapping_id,account_id,seller_sku,normalized_seller_sku,catalog_item_id,selected_options,created_at,updated_at)
       SELECT 'map_'||n,$1,'SKU-'||n,'sku-'||n,'cat_'||n,'[]',now(),now() FROM generate_series(1,$2::int) n`,
      [accountId, CARDS],
    );
    for (const table of ["inventory_switch_members", "inventory_switch_revisions"])
      await db.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
  });

  it.each([
    ["were empty", 0],
    ["held a few of another seller's records", 5],
  ])("handles each record a few times when the tables were last counted while they %s", async (_, cards) => {
    if (cards) await stageRun("acc_another", "00000000-0000-0000-0000-000000000002", cards);
    await db.query("ANALYZE");
    await stageRun(accountId, largeRun, CARDS);
    const units = Array.from({ length: CARDS }, (_, index) => 1 + ((index + 1) % 4)).reduce((sum, n) => sum + n, 0);
    const summary = counted();
    const before = await read(summary.client);
    expect(before).toMatchObject({
      status: "matched",
      history: { orders: CARDS, receipts: 0, pending: 0, unknownCost: 0 },
      comparison: { differenceCount: 0, units: { agree: CARDS, expected: units, available: units } },
    });
    const activation = counted();
    const digest = await activate(activation.client);
    expect(summary.reads).toHaveLength(2);
    expect(activation.reads).toHaveLength(3);
    for (const rows of [...summary.reads, ...activation.reads]) expect(rows).toBeLessThan(CARDS * 20);

    await db.query("ANALYZE");
    expect(await read(db)).toEqual(before);
    expect(await activate(db)).toBe(digest);
  });
});
