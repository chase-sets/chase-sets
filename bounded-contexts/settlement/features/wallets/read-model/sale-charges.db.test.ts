import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as settlementModule } from "../../../index";
import { readSaleCharges } from "./sale-charges";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["settlement"] as const;

describeDb("what an order took from its seller's wallet", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "settlement_sale_charges");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
    pool = pools.settlement;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pool.query(settlementModule.schemaSql);
    await pool.query(
      `INSERT INTO settlement_wallet_pages (
         account_id, currency_code, pending_balance_amount, available_balance_amount,
         total_credited_amount, total_debited_amount, opened_at, updated_at
       ) SELECT account_id, 'usd', 0, 0, 0, 0, now(), now() FROM unnest(ARRAY['acc_seller', 'acc_other']) account_id`,
    );
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  let entries = 0;
  async function post(orderId: string, kind: string, direction: string, amount: string, accountId = "acc_seller") {
    await pool.query(
      `INSERT INTO settlement_ledger_entry_pages (
         ledger_entry_id, account_id, kind, direction, amount, currency_code, funds_status, order_id, posted_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'usd', 'available', $6, now(), now())`,
      [`led_${(entries += 1)}`, accountId, kind, direction, amount, orderId],
    );
  }

  type Label = Readonly<{ cents: number | null; refund?: "rejected" | "refunded" }>;
  async function ship(orderId: string, shipmentId: string, labels: readonly Label[]) {
    await pool.query(
      `INSERT INTO settlement_order_fulfillment_sources (
         shipment_id, order_id, buyer_account_id, seller_account_id, status, created_at, updated_at
       ) VALUES ($1, $2, 'acc_buyer', 'acc_seller', 'dispatched', now(), now())`,
      [shipmentId, orderId],
    );
    for (const [index, { cents, refund }] of labels.entries()) {
      const label = `${shipmentId}_${index}`;
      await pool.query(
        `INSERT INTO settlement_marketplace_label_postage (
           shipment_id, label_identity, source_event_id, order_id, seller_account_id, postage_amount_cents, outcome,
           debit_ledger_entry_id, refund_ledger_entry_id, refunded_at, refund_status, policy_version,
           source_recorded_at, label_attached_at, last_stream_version, updated_at
         ) VALUES ($1, $2, $2, $3, 'acc_seller', $4::int,
           CASE WHEN $4::int IS NULL THEN 'skipped-null-amount' ELSE 'debit-posted' END,
           CASE WHEN $4::int IS NOT NULL THEN 'debit_' || $2 END,
           CASE WHEN $5::text = 'refunded' THEN 'refund_' || $2 END,
           CASE WHEN $5::text = 'refunded' THEN now() END, $5::text, 'test', now(), now(), 1, now())`,
        [shipmentId, label, orderId, cents, refund ?? null],
      );
    }
  }

  const read = (...orderIds: string[]) => readSaleCharges(pool, { sellerAccountId: "acc_seller", orderIds });

  it("nets refunds and disputes, and leaves out the sale itself, postage and other wallets", async () => {
    await post("ord_1", "sale", "credit", "21.50");
    await post("ord_1", "refund", "debit", "5.00");
    await post("ord_1", "adjustment", "debit", "10.25");
    await post("ord_1", "adjustment", "credit", "10.25");
    await post("ord_1", "refund", "debit", "0.75", "acc_other");

    expect(await read()).toEqual(new Map());
    expect(await read("ord_1", "ord_2")).toEqual(
      new Map([
        ["ord_1", { refund: 500, postage: null }],
        ["ord_2", { refund: 0, postage: null }],
      ]),
    );
  });

  it("adds up the label each shipment used, and knows no postage while one is not settled", async () => {
    await ship("ord_one", "shp_one", [{ cents: 501 }]);
    await ship("ord_two", "shp_two_a", [{ cents: 501 }]);
    await ship("ord_two", "shp_two_b", [{ cents: 250, refund: "refunded" }, { cents: 300 }]);
    // Neither label was given back, so one of them was given up and its postage may still return.
    await ship("ord_both", "shp_both", [{ cents: 501 }, { cents: 501 }]);
    // A refused refund leaves its label paid, whether it was used after all or replaced.
    await ship("ord_refused", "shp_refused", [{ cents: 501, refund: "rejected" }]);
    await ship("ord_replaced", "shp_replaced", [{ cents: 501, refund: "rejected" }, { cents: 300 }]);
    await ship("ord_returned", "shp_returned", [{ cents: 501, refund: "refunded" }]);
    await ship("ord_uncharged", "shp_uncharged", [{ cents: null }]);
    await ship("ord_part", "shp_part_a", [{ cents: 501 }]);
    await ship("ord_part", "shp_part_b", [{ cents: null }]);

    const expected: readonly (readonly [string, number | null])[] = [
      ["ord_one", 501],
      ["ord_two", 801],
      ["ord_both", null],
      ["ord_refused", 501],
      ["ord_replaced", 801],
      ["ord_returned", null],
      ["ord_uncharged", null],
      ["ord_part", null],
    ];
    const charges = await read(...expected.map(([orderId]) => orderId));
    expect([...charges].map(([orderId, { postage }]) => [orderId, postage])).toEqual(expected);
  });
});
