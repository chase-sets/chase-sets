import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { readUnfinishedPayouts } from "../../payouts/read-model/unfinished-payouts";
import { module as settlementModule } from "../../../index";
import { createSettlementAccountWalletReader } from "../api/account-wallet-reader";
import { CLOSED_ACCOUNTS_PER_READ, createClosedAccountBalances } from "./closed-account-balances";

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

  /** Identity's port over these closed accounts, and the size of each page it gave. */
  function accounts(ids: readonly string[]) {
    const pages: number[] = [];
    const listClosedAccountIds = async ({ after, limit }: Readonly<{ after: string | null; limit: number }>) => {
      const page = [...ids]
        .sort()
        .filter((id) => after === null || id > after)
        .slice(0, limit);
      pages.push(page.length);
      return page;
    };
    return { pages, listClosedAccountIds };
  }

  it("lists each closed account that has or owes any money, longest unchanged first, and no other", async () => {
    await wallet("acc_sales", 5, "12.50");
    await wallet("acc_pending", 4, "0", "3.00");
    await wallet("acc_added", 3, "0", "0", "20.00");
    await wallet("acc_owes", 2, "-4.00");
    await wallet("acc_part", 1, "-20.00", "0", "25.00");
    // Amounts that cancel out are still money to look at, but they come after the others.
    await wallet("acc_offset", 2, "-10.00", "10.00");
    await wallet("acc_offset_added", 1, "-20.00", "0", "20.00");
    await wallet("acc_empty", 1, "0");
    await wallet("acc_open", 1, "99.00");
    const closed = [
      "acc_sales",
      "acc_pending",
      "acc_added",
      "acc_owes",
      "acc_part",
      "acc_offset",
      "acc_offset_added",
      "acc_empty",
      "acc_no_wallet",
    ];
    const list = createClosedAccountBalances(pool, accounts(closed));

    const all = await list({ limit: 25 });
    expect(all.total).toBe(7);
    expect(all.items.map((item) => item.account_id)).toEqual([
      "acc_part",
      "acc_owes",
      "acc_added",
      "acc_pending",
      "acc_sales",
      "acc_offset_added",
      "acc_offset",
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
    expect(first.total).toBe(7);
    expect(first.items.map((item) => item.account_id)).toEqual(["acc_part", "acc_owes"]);
    expect(await createClosedAccountBalances(pool, accounts([]))({ limit: 25 })).toEqual({ items: [], total: 0 });
  });

  it("reads the closed accounts a page at a time, and counts and orders them across the pages", async () => {
    const ids = Array.from(
      { length: CLOSED_ACCOUNTS_PER_READ * 2 + 1 },
      (_, index) => `acc_${String(index).padStart(6, "0")}`,
    );
    const [first, second, third] = [ids[0]!, ids[CLOSED_ACCOUNTS_PER_READ]!, ids.at(-1)!];
    await wallet(first, 3, "1.00");
    await wallet(ids[1]!, 1, "-5.00", "5.00");
    await wallet(second, 1, "2.00");
    await wallet(third, 2, "3.00");
    const closed = accounts(ids);
    const list = createClosedAccountBalances(pool, closed);

    const all = await list({ limit: 25 });
    expect(all.total).toBe(4);
    expect(all.items.map((item) => item.account_id)).toEqual([second, third, first, ids[1]]);
    expect(closed.pages).toEqual([CLOSED_ACCOUNTS_PER_READ, CLOSED_ACCOUNTS_PER_READ, 1]);

    const short = await list({ limit: 2 });
    expect(short.total).toBe(4);
    expect(short.items.map((item) => item.account_id)).toEqual([second, third]);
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

  it("tells payouts that are under way, arrived and failed apart", async () => {
    const payout = (id: string, status: string) =>
      pool.query(
        `INSERT INTO settlement_payout_pages (payout_id, account_id, amount, requested_amount, fee_amount, net_amount, currency_code, status, requested_at, updated_at)
         VALUES ($1, 'acc_seller', 10, 10, 0, 10, 'usd', $2, now(), now())`,
        [id, status],
      );
    await payout("pyo_requested", "requested");
    await payout("pyo_sent", "in-transit");
    await payout("pyo_paid", "completed");
    await payout("pyo_failed", "failed");
    const read = (...ids: string[]) => readUnfinishedPayouts(pool, ids);
    expect(await read()).toEqual({ underWay: false, failed: false });
    expect(await read("pyo_paid")).toEqual({ underWay: false, failed: false });
    expect(await read("pyo_paid", "pyo_requested")).toEqual({ underWay: true, failed: false });
    expect(await read("pyo_sent")).toEqual({ underWay: true, failed: false });
    expect(await read("pyo_failed", "pyo_paid")).toEqual({ underWay: false, failed: true });
    // Asked for a moment ago: its page is not there yet.
    expect(await read("pyo_new")).toEqual({ underWay: true, failed: false });
  });
});
