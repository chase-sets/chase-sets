import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  admitProductAlertListPlan,
  listOwner,
  productAlertListBinary,
  requestIncumbentProductAlertList,
  runProductAlertListFixture,
  runRustProductAlertList,
} from "./product-alert-list-parity.test-support";
import { listProductAlerts } from "./queries";
import { discoveryProductAlertSchemaSql } from "./schema";

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!productAlertListBinary)("Rust Product Alert list on disposable Postgres", () => {
  let pool: PgTransactionalPool | undefined;

  beforeAll(async () => {
    const target = databaseUrl ? URL.parse(databaseUrl) : null;
    if (
      !databaseUrl ||
      !target ||
      !["postgres:", "postgresql:"].includes(target.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname) ||
      target.search ||
      target.hash
    ) {
      throw new Error("Product Alert list parity requires the loopback disposable test database.");
    }
    if (!productAlertListBinary) throw new Error("Expected a Product Alert list fixture path.");
    const plan = runProductAlertListFixture(productAlertListBinary, listOwner, []);
    if (plan.kind !== "listed") throw new Error("Expected a Product Alert read plan.");
    admitProductAlertListPlan(plan, listOwner);

    const urls = createMultiContextTestDatabaseUrls(databaseUrl, ["discovery"], "product_alert_list");
    await ensureMultiContextTestDatabases(databaseUrl, urls);
    pool = createMultiContextTestPools(urls).discovery;
    await pool.query(discoveryProductAlertSchemaSql);
    await pool.query(`
      INSERT INTO discovery_product_alert_pages (
        alert_id, account_id, market_side, catalog_catalog_item_id, product_id, selected_options,
        product_summary, threshold_amount, threshold_currency_code, status, created_at, updated_at
      ) VALUES
        ('pal_a', 'acc_owner', 'offer', 'cat_lotus', 'lotus_offer', '{}'::jsonb, NULL,
          NULL, NULL, 'paused', '1969-12-31 23:59:59.999+00', '2026-07-13 05:35:42.123456+02'),
        ('pal_z', 'acc_owner', 'listing', 'cat_lotus', 'lotus_raw',
          '[{"dimensionId":"form","optionId":"raw"},{"dimensionId":null,"optionId":1,"extra":true},{"optionId":"ignore"}]',
          'Raw', 10.00, 'USD', 'active', '2026-07-13 03:24:00+00', '2026-07-13 03:35:42.123456+00'),
        ('pal_deleted', 'acc_owner', 'listing', 'cat_lotus', 'lotus_deleted', '[]', NULL,
          NULL, NULL, 'deleted', '2026-07-13 03:20:00+00', '2026-07-13 03:36:00+00'),
        ('pal_other', 'acc_other', 'listing', 'cat_lotus', 'lotus_other', '[]', NULL,
          1.05, 'CAD', 'active', '2026-07-13 03:25:00+00', '2026-07-13 03:37:00+00')
    `);
  }, 120_000);

  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ discovery: pool });
  });

  it("matches the Hono list with the emitted SQL, including account isolation, deleted rows, and ties", async () => {
    if (!productAlertListBinary || !pool) throw new Error("Product Alert list parity fixtures were not initialized.");
    const db = pool;
    for (const [accountId, ids] of [
      ["acc_owner", ["pal_z", "pal_a"]],
      ["acc_other", ["pal_other"]],
      ["acc_empty", []],
    ] as const) {
      const actor = { ...listOwner, accountId };
      const response = await requestIncumbentProductAlertList(actor, (input) => listProductAlerts(db, input));
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        items: { alert_id: string; threshold_amount: string | null; updated_at: string }[];
        total: number;
        count: number;
      };
      expect(body.items.map(({ alert_id }) => alert_id)).toEqual(ids);
      expect(body.count).toBe(ids.length);
      expect(body.total).toBe(ids.length);
      if (accountId === "acc_owner") {
        expect(body.items[0]).toMatchObject({ threshold_amount: "10.00", updated_at: "2026-07-13T03:35:42.123Z" });
      }
      expect(await runRustProductAlertList(productAlertListBinary, db, actor)).toEqual(body);
    }
  });
});
