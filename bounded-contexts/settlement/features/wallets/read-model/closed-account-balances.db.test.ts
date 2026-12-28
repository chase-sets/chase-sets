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
import { createSettlementAccountWalletReader } from "../api/account-wallet-reader";
import { createClosedAccountBalances } from "./closed-account-balances";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["settlement"] as const;

describeDb("what the wallets of closed accounts still hold", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "settlement_closed_wallets",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
    pool = pools.settlement;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pool.query(settlementModule.schemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  async function wallet(accountId: string, day: number, available: string, pending = "0", prepaid = "0") {
    await pool.query(
      `INSERT INTO settlement_wallet_pages (
         account_id, currency_code, pending_balance_amount, available_balance_amount, prepaid_balance_amount,
         total_credited_amount, total_debited_amount, opened_at, updated_at
       ) VALUES ($1, 'usd', $2, $3, $4, 0, 0, now(), $5)`,
      [accountId, pending, available, prepaid, `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`],
    );
  }

  it("lists each closed account that has or owes any money, longest unchanged first, and no other", async () => {
    await wallet("acc_sales", 5, "12.50");
    await wallet("acc_pending", 4, "0", "3.00");
    await wallet("acc_added", 3, "0", "0", "20.00");
    await wallet("acc_owes", 2, "-4.00");
    await wallet("acc_part", 1, "-20.00", "0", "25.00");
    // Its added money went back to the card outside Payments, and an adjustment stands for that.
    await wallet("acc_settled", 1, "-20.00", "0", "20.00");
    await wallet("acc_empty", 1, "0");
    await wallet("acc_open", 1, "99.00");
    const closed = [
      "acc_sales",
      "acc_pending",
      "acc_added",
      "acc_owes",
      "acc_part",
      "acc_settled",
      "acc_empty",
      "acc_no_wallet",
    ];
    const list = createClosedAccountBalances(pool, { listClosedAccountIds: async () => closed });

    const all = await list({ limit: 25 });
    expect(all.total).toBe(5);
    expect(all.items.map((item) => item.account_id)).toEqual([
      "acc_part",
      "acc_owes",
      "acc_added",
      "acc_pending",
      "acc_sales",
    ]);
    expect(all.items[2]).toEqual({
      account_id: "acc_added",
      currency_code: "usd",
      available_balance_amount: "0.00",
      pending_balance_amount: "0.00",
      prepaid_balance_amount: "20.00",
      updated_at: expect.anything(),
    });

    const first = await list({ limit: 2 });
    expect(first.total).toBe(5);
    expect(first.items).toHaveLength(2);
    expect(await createClosedAccountBalances(pool, { listClosedAccountIds: async () => [] })({ limit: 25 })).toEqual({
      items: [],
      total: 0,
    });
  });

  it("says a wallet is unfinished while a report about added money is kept for it", async () => {
    const reader = createSettlementAccountWalletReader(pool);
    expect(await reader.read("acc_seller")).toMatchObject({ prepaid: "0.00", unfinished: false });
    await pool.query(
      `INSERT INTO settlement_wallet_funding_kept_facts (event_id, event_type, account_id, funding_id, event_data, event_context)
       VALUES ('evt_1', 'payments.wallet-funding-captured', 'acc_seller', 'wfp_1', '{}', '{}')`,
    );
    expect(await reader.read("acc_seller")).toMatchObject({ prepaid: "0.00", unfinished: true });
    expect(await reader.read("acc_other")).toMatchObject({ unfinished: false });
  });
});
