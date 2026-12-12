import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { expect, it } from "vitest";
import {
  listOwner,
  planCortenProductAlertList,
  productAlertFixtureDatabase,
  productAlertListDatabaseConfig,
  productAlertListWireBinary,
  requestIncumbentProductAlertList,
  runCortenProductAlertList,
} from "./product-alert-list-parity.test-support";
import { listProductAlerts } from "./queries";
import { discoveryProductAlertSchemaSql } from "./schema";

const config = productAlertListDatabaseConfig(
  process.env.DISCOVERY_PRODUCT_ALERT_LIST_PARITY_PG_URL,
  process.env.DISCOVERY_PRODUCT_ALERT_LIST_PARITY_PG_NONCE,
  productAlertListWireBinary,
);

async function assertDisposableTarget(db: PgQueryable, marker: string) {
  const result = await db.query(
    `SELECT current_user::text AS role,
            pg_catalog.current_setting('server_version_num')::integer / 10000 AS major,
            pg_catalog.shobj_description(d.oid, 'pg_database') = $2 AS marked,
            d.datdba = r.oid AND NOT r.rolsuper AS dedicated_owner,
            pg_catalog.to_regnamespace('product_alert_list_wire') IS NULL
              AND pg_catalog.to_regclass('public.discovery_product_alert_pages') IS NULL AS empty
       FROM pg_catalog.pg_database AS d
       JOIN pg_catalog.pg_roles AS r ON r.rolname = current_user
      WHERE d.datname = $1 AND d.datname = pg_catalog.current_database()`,
    [productAlertFixtureDatabase, marker],
  );
  expect(result.rows).toEqual([
    { role: productAlertFixtureDatabase, major: 18, marked: true, dedicated_owner: true, empty: true },
  ]);
}

it.skipIf(config === undefined)(
  "matches mounted Product Alert Hono and Corten GET/HEAD on one disposable PostgreSQL snapshot",
  async () => {
    if (!config) throw new Error("Missing disposable Product Alert list parity opt-in.");
    for (const method of ["GET", "HEAD"] as const) planCortenProductAlertList(config.binary, listOwner, method);
    const pools = createMultiContextTestPools({ test: config.url });
    try {
      const db = await pools.test.connect();
      try {
        await assertDisposableTarget(db, config.marker);
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        try {
          const lease = await db.query("SELECT pg_try_advisory_xact_lock(94, 441819) AS held");
          expect(lease.rows).toEqual([{ held: true }]);
          await assertDisposableTarget(db, config.marker);
          await db.query("SET LOCAL statement_timeout = '3s'");
          await db.query("CREATE SCHEMA product_alert_list_wire");
          await db.query("SET LOCAL search_path = product_alert_list_wire, pg_catalog");
          await db.query(discoveryProductAlertSchemaSql);
          await db.query(`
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

          for (const [accountId, ids] of [
            ["acc_owner", ["pal_z", "pal_a"]],
            ["acc_other", ["pal_other"]],
            ["acc_empty", []],
          ] as const) {
            const actor = { ...listOwner, accountId };
            for (const method of ["GET", "HEAD"] as const) {
              const incumbent = await requestIncumbentProductAlertList(
                actor,
                (input) => listProductAlerts(db, input),
                method,
              );
              const native = await runCortenProductAlertList(config.binary, db, actor, method);
              expect(incumbent.status).toBe(200);
              expect(native).toMatchObject({ status: 200, contentType: incumbent.headers.get("content-type") });
              if (method === "HEAD") {
                expect(await incumbent.text()).toBe("");
                expect(native.body).toBe("");
                continue;
              }
              const body = (await incumbent.json()) as {
                items: { alert_id: string; threshold_amount: string | null; updated_at: string }[];
                total: number;
                count: number;
              };
              expect(body.items.map(({ alert_id }) => alert_id)).toEqual(ids);
              expect(body.count).toBe(ids.length);
              expect(body.total).toBe(ids.length);
              if (accountId === "acc_owner") {
                expect(body.items[0]).toMatchObject({
                  threshold_amount: "10.00",
                  updated_at: "2026-07-13T03:35:42.123Z",
                });
              }
              expect(JSON.parse(native.body)).toEqual(body);
            }
          }
        } finally {
          await db.query("ROLLBACK");
        }
        await assertDisposableTarget(db, config.marker);
      } finally {
        db.release();
      }
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  30_000,
);
