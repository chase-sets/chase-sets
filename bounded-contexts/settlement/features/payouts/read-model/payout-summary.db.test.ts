import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createFakeMoneyMovementGateway } from "@chase-sets/money-movement/test-support";
import { module as settlementModule } from "../../../index";
import type { PayoutReadinessServices } from "../../payout-readiness/api/runtime";
import { createWalletRuntime } from "../../wallets/api/runtime";
import { createPayoutRuntime } from "../api/runtime";
import { buildPayoutSummary } from "./payout-summary";
import {
  CLOSED_PAYOUT_TRANSFER_NOT_RETURNED,
  FAILED_PAYOUT_HOLDS_UNMATCHED_WALLET_MONEY,
  getAccountPayoutRiskSummary,
  listPayouts,
  listPayoutsNeedingReconciliation,
  listPayoutSummaryRows,
  recordSettlementProviderOperationPending,
  renewPayoutReconciliationWorkClaim,
} from "./queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

describeDb("settlement payout summary SQL", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<"settlement", PgTransactionalPool>> | undefined;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["settlement"], "payout_summary");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.settlement;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ settlement: pool });
    await pool.query(settlementModule.schemaSql);
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  async function insertPayout(payoutId: string, accountId: string, status: string, updatedAt: string) {
    await pool.query(
      `INSERT INTO settlement_payout_pages (
         payout_id, account_id, amount, requested_amount, fee_amount, net_amount, currency_code,
         status, requested_at, updated_at
       ) VALUES ($1, $2, 10.00, 10.00, 0.00, 10.00, 'usd', $3, $4, $4)`,
      [payoutId, accountId, status, updatedAt],
    );
  }

  // Two payouts in one millisecond whose IDs sort against their times: only the
  // stored timestamp, not the millisecond text the rows carry, orders them.
  async function insertSameMillisecondPair(status = "failed") {
    await insertPayout("pyt_z_older", "acct-1", status, "2026-10-29T02:00:00.123100Z");
    await insertPayout("pyt_a_newer", "acct-1", status, "2026-10-29T02:00:00.123400Z");
  }

  async function insertWalletEntry(payoutId: string, direction: "debit" | "credit") {
    await pool.query(
      `INSERT INTO settlement_wallet_pages (
         account_id, currency_code, pending_balance_amount, available_balance_amount,
         total_credited_amount, total_debited_amount
       ) VALUES ('acct-1', 'usd', 0, 0, 0, 0)
       ON CONFLICT (account_id) DO NOTHING`,
    );
    await pool.query(
      `INSERT INTO settlement_ledger_entry_pages (
         ledger_entry_id, account_id, kind, direction, amount, currency_code, funds_status,
         payout_id, posted_at, updated_at
       ) VALUES ($1, 'acct-1', $2, $3, 10.00, 'usd', 'available', $4, NOW(), NOW())`,
      [`led_${direction}_${payoutId}`, direction === "debit" ? "payout" : "payout-reversal", direction, payoutId],
    );
  }

  async function insertProviderOperation(
    payoutId: string,
    operationKind: string,
    status: "succeeded" | "failed",
    providerObjectReference: string | null,
  ) {
    await pool.query(
      `INSERT INTO settlement_provider_operations (
         operation_key, provider_name, operation_kind, account_id, payout_id, idempotency_key,
         status, provider_object_reference, created_at, updated_at
       ) VALUES ($1, 'fake', $2, 'acct-1', $3, $1, $4, $5, NOW(), NOW())`,
      [`${payoutId}:${operationKind}`, operationKind, payoutId, status, providerObjectReference],
    );
  }

  it("lists payouts in one millisecond latest first, page by page", async () => {
    await insertSameMillisecondPair();

    const list = await listPayouts(pool, { accountId: "acct-1" });
    expect(list.items.map((row) => row.payout_id)).toEqual(["pyt_a_newer", "pyt_z_older"]);
    const firstPage = await listPayouts(pool, { accountId: "acct-1", limit: 1, offset: 0 });
    const secondPage = await listPayouts(pool, { accountId: "acct-1", limit: 1, offset: 1 });
    expect([...firstPage.items, ...secondPage.items].map((row) => row.payout_id)).toEqual([
      "pyt_a_newer",
      "pyt_z_older",
    ]);

    const summary = await listPayoutSummaryRows(pool, "acct-1");
    expect(summary.items.map((row) => row.payout_id)).toEqual(["pyt_a_newer", "pyt_z_older"]);
    expect(list.items.map((row) => [row.updated_at, row.failed_at])).toEqual([
      ["2026-10-29T02:00:00.123Z", null],
      ["2026-10-29T02:00:00.123Z", null],
    ]);
  });

  it("reconciles payouts in one millisecond oldest first, with or without a claim", async () => {
    await insertSameMillisecondPair("in-transit");

    const unclaimed = await listPayoutsNeedingReconciliation(pool, { accountId: "acct-1", limit: 1 });
    expect(unclaimed.map((row) => row.payout_id)).toEqual(["pyt_z_older"]);

    const claimed = await listPayoutsNeedingReconciliation(pool, {
      accountId: "acct-1",
      limit: 2,
      claimOwnerId: "worker-same-millisecond",
    });
    expect(claimed.map((row) => row.payout_id)).toEqual(["pyt_z_older", "pyt_a_newer"]);
    expect(claimed.map((row) => [row.updated_at, row.failed_at])).toEqual([
      ["2026-10-29T02:00:00.123Z", null],
      ["2026-10-29T02:00:00.123Z", null],
    ]);
  });

  it("reconciles a failed payout only while its money is unaccounted for", async () => {
    // The wallet still holds this one's debit.
    await insertPayout("held", "acct-1", "failed", "2026-10-29T01:00:00.000Z");
    await insertWalletEntry("held", "debit");
    // Credited, and nothing was ever sent.
    await insertPayout("settled", "acct-1", "failed", "2026-10-29T02:00:00.000Z");
    await insertWalletEntry("settled", "debit");
    await insertWalletEntry("settled", "credit");
    await insertProviderOperation("settled", "platform-transfer-create", "failed", null);
    // Credited, but its transfer was not returned.
    await insertPayout("unreturned", "acct-1", "failed", "2026-10-29T03:00:00.000Z");
    await insertWalletEntry("unreturned", "debit");
    await insertWalletEntry("unreturned", "credit");
    await insertProviderOperation("unreturned", "platform-transfer-create", "succeeded", "tr_unreturned");
    await insertProviderOperation("unreturned", "platform-transfer-reversal", "failed", null);
    // Credited, and its transfer was returned.
    await insertPayout("returned", "acct-1", "failed", "2026-10-29T04:00:00.000Z");
    await insertWalletEntry("returned", "debit");
    await insertWalletEntry("returned", "credit");
    await insertProviderOperation("returned", "platform-transfer-create", "succeeded", "tr_returned");
    await insertProviderOperation("returned", "platform-transfer-reversal", "succeeded", "trr_returned");
    await insertPayout("moving", "acct-1", "in-transit", "2026-10-29T05:00:00.000Z");

    const unclaimed = await listPayoutsNeedingReconciliation(pool, { accountId: "acct-1" });
    expect(unclaimed.map((row) => row.payout_id)).toEqual(["moving", "held", "unreturned"]);

    const claimed = await listPayoutsNeedingReconciliation(pool, {
      accountId: "acct-1",
      claimOwnerId: "worker-failed-payouts",
    });
    // A pass alternates between failed payouts and payouts that can still move, so a slow one reaches both.
    expect(claimed.map((row) => row.payout_id)).toEqual(["held", "moving", "unreturned"]);
  });

  /** `count` payouts in one status, written at the same time. */
  async function insertPayouts(prefix: string, count: number, status: string, updatedAt: string) {
    await pool.query(
      `INSERT INTO settlement_payout_pages (
         payout_id, account_id, amount, requested_amount, fee_amount, net_amount, currency_code,
         status, requested_at, updated_at
       )
       SELECT $1 || lpad(n::text, 3, '0'), 'acct-1', 10.00, 10.00, 0.00, 10.00, 'usd', $2, $3, $3
       FROM generate_series(1, $4::int) AS n`,
      [prefix, status, updatedAt, count],
    );
  }

  /** One pass as a worker runs it: it takes up to 100 payouts and gets to the first `reaches` of them. */
  async function pass(reaches = 100, claimOwnerId = "worker-pass") {
    const claimTtlMs = 60_000;
    const taken = await listPayoutsNeedingReconciliation(pool, { limit: 100, claimOwnerId, claimTtlMs });
    const reached = taken.slice(0, reaches).map((row) => row.payout_id);
    for (const payoutId of reached) {
      expect(await renewPayoutReconciliationWorkClaim(pool, { payoutId, claimOwnerId, claimTtlMs })).toBe(true);
    }
    return reached;
  }

  it("reaches a payout whose money is unaccounted for on the next pass, however many payouts are in transit", async () => {
    await insertPayouts("moving_", 120, "in-transit", "2026-10-29T01:00:00.000Z");
    // Failed after all of those, with its debit still in the wallet.
    await insertPayout("held", "acct-1", "failed", "2026-10-29T05:00:00.000Z");
    await insertWalletEntry("held", "debit");

    const first = await pass();
    expect(first).toHaveLength(100);
    expect(first).toContain("held");

    // The next pass starts with the payouts the first one did not get to, so every payout has had its turn.
    const second = await pass();
    expect(second).toContain("held");
    expect(new Set([...first, ...second].filter((payoutId) => payoutId.startsWith("moving_"))).size).toBe(120);
  });

  it("gives a payout a slow pass did not get to its turn on the next one, and reaches failed payouts each time", async () => {
    await insertPayouts("moving_", 20, "in-transit", "2026-10-29T01:00:00.000Z");
    await insertPayout("held", "acct-1", "failed", "2026-10-29T05:00:00.000Z");
    await insertWalletEntry("held", "debit");

    const reached = new Set<string>();
    for (let run = 0; run < 10; run += 1) {
      const payoutIds = await pass(3);
      expect(payoutIds).toContain("held");
      payoutIds.forEach((payoutId) => reached.add(payoutId));
    }

    // Two payouts in transit on each of ten passes: all twenty, none of them twice.
    expect(reached.size).toBe(21);
  });

  it("leaves the payouts a pass still holds to it, and gives another worker the ones after them", async () => {
    await insertPayouts("moving_", 130, "in-transit", "2026-10-29T01:00:00.000Z");

    const first = await pass(2, "worker-a");
    const second = await pass(100, "worker-b");

    expect(first).toEqual(["moving_001", "moving_002"]);
    expect(second).toHaveLength(30);
    expect(second[0]).toBe("moving_101");

    // The first worker stopped. What it never got to comes before what either of them has reached.
    await pool.query(`UPDATE settlement_work_claims SET claim_expires_at = NOW() - INTERVAL '1 second'`);
    const third = await pass(100, "worker-b");
    expect(third[0]).toBe("moving_003");
    expect(new Set([...first, ...second, ...third]).size).toBe(130);
  });

  it("gives payouts in transit their turn while more failed payouts wait than one pass takes", async () => {
    await insertPayouts("held_", 130, "failed", "2026-10-29T01:00:00.000Z");
    await pool.query(
      `INSERT INTO settlement_wallet_pages (
         account_id, currency_code, pending_balance_amount, available_balance_amount,
         total_credited_amount, total_debited_amount
       ) VALUES ('acct-1', 'usd', 0, 0, 0, 0)`,
    );
    await pool.query(
      `INSERT INTO settlement_ledger_entry_pages (
         ledger_entry_id, account_id, kind, direction, amount, currency_code, funds_status,
         payout_id, posted_at, updated_at
       )
       SELECT 'led_' || payout_id, 'acct-1', 'payout', 'debit', 10.00, 'usd', 'available', payout_id, NOW(), NOW()
       FROM settlement_payout_pages`,
    );
    await insertPayouts("moving_", 60, "in-transit", "2026-10-29T05:00:00.000Z");

    const first = await pass();
    const second = await pass();
    const third = await pass();

    expect(first).toHaveLength(100);
    // Half of a pass is kept for payouts whose money is unaccounted for; the rest goes to whoever waited longest.
    expect(second.filter((payoutId) => payoutId.startsWith("held_"))).toHaveLength(50);
    expect(second.filter((payoutId) => payoutId.startsWith("moving_"))).toHaveLength(50);
    expect(new Set([...first, ...second, ...third]).size).toBe(190);
  });

  it("checks a paid payout again once a day for ten days, in case its bank returned it", async () => {
    const paid = async (payoutId: string, daysAgo: number, providerPayoutReference: string | null) => {
      await insertPayout(payoutId, "acct-1", "completed", "2026-10-29T01:00:00.000Z");
      await pool.query(
        `UPDATE settlement_payout_pages
         SET completed_at = NOW() - ($2::text || ' days')::interval, provider_payout_reference = $3
         WHERE payout_id = $1`,
        [payoutId, daysAgo, providerPayoutReference],
      );
    };
    await paid("paid_this_week", 2, "po_this_week");
    await paid("paid_long_ago", 11, "po_long_ago");
    await paid("paid_without_reference", 2, null);

    // A paid payout is not one that needs attention.
    expect(await listPayoutsNeedingReconciliation(pool, { accountId: "acct-1" })).toEqual([]);

    expect(await pass()).toEqual(["paid_this_week"]);
    expect(await pass()).toEqual([]);

    await pool.query(
      `UPDATE settlement_work_claims
       SET updated_at = NOW() - INTERVAL '25 hours', claim_expires_at = NOW() - INTERVAL '25 hours'
       WHERE work_kind = 'payout-reconciliation' AND entity_id = 'paid_this_week'`,
    );
    expect(await pass()).toEqual(["paid_this_week"]);
  });

  it("stops taking a failed payout for wallet money a review says cannot be matched, and keeps it listed", async () => {
    const review = (payoutId: string, reason: string) =>
      recordSettlementProviderOperationPending(pool, {
        operationKey: `payout:${payoutId}:review:${reason.length}`,
        providerName: "fake",
        operationKind: "payout-review-required",
        accountId: "acct-1",
        payoutId,
        idempotencyKey: `payout:${payoutId}:review:${reason.length}`,
        request: { reason },
      });
    await insertPayout("unmatched", "acct-1", "failed", "2026-10-29T01:00:00.000Z");
    await insertWalletEntry("unmatched", "debit");
    // The same, with a transfer that was not returned.
    await insertPayout("unmatched_unreturned", "acct-1", "failed", "2026-10-29T02:00:00.000Z");
    await insertWalletEntry("unmatched_unreturned", "debit");
    await insertProviderOperation("unmatched_unreturned", "platform-transfer-create", "succeeded", "tr_unreturned");
    // Reviewed for another reason: a pass can still return its money.
    await insertPayout("refused_return", "acct-1", "failed", "2026-10-29T03:00:00.000Z");
    await insertWalletEntry("refused_return", "debit");
    // Credited while its transfer stands: a pass can only report it.
    await insertPayout("credited_unreturned", "acct-1", "failed", "2026-10-29T04:00:00.000Z");
    await insertWalletEntry("credited_unreturned", "debit");
    await insertWalletEntry("credited_unreturned", "credit");
    await insertProviderOperation("credited_unreturned", "platform-transfer-create", "succeeded", "tr_credited");
    const all = ["unmatched", "unmatched_unreturned", "refused_return", "credited_unreturned"];

    expect(await pass()).toEqual(all);

    await review("unmatched", FAILED_PAYOUT_HOLDS_UNMATCHED_WALLET_MONEY);
    await review("unmatched_unreturned", FAILED_PAYOUT_HOLDS_UNMATCHED_WALLET_MONEY);
    await review("refused_return", "The provider did not return a failed payout's transfer.");

    expect(await pass()).toEqual(["unmatched_unreturned", "refused_return", "credited_unreturned"]);

    await review("unmatched_unreturned", CLOSED_PAYOUT_TRANSFER_NOT_RETURNED);
    await review("credited_unreturned", CLOSED_PAYOUT_TRANSFER_NOT_RETURNED);

    expect(await pass()).toEqual(["refused_return"]);
    // They still need a person, so the list of payouts needing attention keeps them.
    const listed = await listPayoutsNeedingReconciliation(pool, { accountId: "acct-1" });
    expect(listed.map((row) => row.payout_id)).toEqual(all);
  });

  it("gives the end of the pause after the latest failed payout of the last week", async () => {
    const hour = 3_600_000;
    const now = Date.now();
    const at = (hoursAgo: number) => new Date(now - hoursAgo * hour).toISOString();
    const latest = at(24);
    await insertPayout("failed-before-the-week", "acct-1", "failed", at(8 * 24));
    await insertPayout("failed-earlier", "acct-1", "failed", at(72));
    await insertPayout("failed-latest", "acct-1", "failed", latest);
    await insertPayout("paid-since", "acct-1", "completed", at(2));
    await insertPayout("other-account", "acct-2", "failed", at(1));

    const risk = await getAccountPayoutRiskSummary(pool, "acct-1");
    expect(risk.failed_payout_count).toBe(2);
    // Seven calendar days in the database's time zone: a week, give or take a clock change.
    const end = Date.parse(risk.recent_failure_pause_ends_at ?? "");
    expect(Math.abs(end - (Date.parse(latest) + 7 * 24 * hour))).toBeLessThanOrEqual(hour);
    expect(risk.recent_failure_pause_ends_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    expect(await getAccountPayoutRiskSummary(pool, "acct-3")).toMatchObject({
      failed_payout_count: 0,
      recent_failure_pause_ends_at: null,
    });
  });

  it("says with a failed payout's summary row whether its money is back and when its pause ends", async () => {
    await insertPayout("returned", "acct-1", "failed", "2026-10-05T02:00:00.000Z");
    await insertWalletEntry("returned", "debit");
    await insertWalletEntry("returned", "credit");
    await insertPayout("held", "acct-1", "failed", "2026-10-06T02:00:00.000Z");
    await insertWalletEntry("held", "debit");
    await insertPayout("never-debited", "acct-1", "failed", "2026-10-07T02:00:00.000Z");
    await insertPayout("moving", "acct-1", "in-transit", "2026-10-08T02:00:00.000Z");

    const result = await listPayoutSummaryRows(pool, "acct-1");
    expect(result.items.map((row) => [row.payout_id, row.money_returned, row.request_pause_ends_at])).toEqual([
      ["moving", false, null],
      ["never-debited", true, "2026-10-14T02:00:00.000Z"],
      ["held", false, "2026-10-13T02:00:00.000Z"],
      ["returned", true, "2026-10-12T02:00:00.000Z"],
    ]);

    const summary = buildPayoutSummary({
      ...result,
      availability: { can_request: true, unavailable_reasons: [], unavailable_reason_details: [], paused_until: null },
      evaluatedAt: "2026-10-13T12:00:00.000Z",
    });
    // Only the one whose money is back and whose pause is over has left.
    expect(summary.blocked_payouts.map((row) => row.payout_id)).toEqual(["moving", "never-debited", "held"]);
  });

  it("puts a failed payout's steps in the order they happened", async () => {
    await insertPayout("failed", "acct-1", "failed", "2026-10-05T02:00:00.000Z");
    await pool.query(`UPDATE settlement_payout_pages SET sent_at = $1, failed_at = $2 WHERE payout_id = 'failed'`, [
      "2026-10-05T02:03:00.000Z",
      "2026-10-06T09:00:00.000Z",
    ]);
    await insertWalletEntry("failed", "debit");
    await insertWalletEntry("failed", "credit");
    await pool.query(
      `UPDATE settlement_ledger_entry_pages
       SET posted_at = CASE direction WHEN 'debit' THEN $1::timestamptz ELSE $2::timestamptz END`,
      ["2026-10-05T02:01:00.000Z", "2026-10-06T09:01:00.000Z"],
    );
    const eventStore = createPostgresEventStore({ pool });
    const checkpointStore = { loadCheckpoint: async () => "0" as never, saveCheckpoint: async () => undefined };
    const payouts = createPayoutRuntime({
      eventStore,
      checkpointStore,
      db: pool,
      wallets: createWalletRuntime({ eventStore, checkpointStore, db: pool }),
      payoutReadiness: {} as PayoutReadinessServices,
      moneyMovementGateway: createFakeMoneyMovementGateway(),
    });

    const timeline = await payouts.getPayoutMoneyTimeline({ payoutId: "failed", accountId: "acct-1" });

    expect(timeline.items.map((item) => [item.kind, item.occurred_at])).toEqual([
      ["payout-requested", "2026-10-05T02:00:00.000Z"],
      ["wallet-payout", "2026-10-05T02:01:00.000Z"],
      ["provider-payout-submitted", "2026-10-05T02:03:00.000Z"],
      ["payout-failed", "2026-10-06T09:00:00.000Z"],
      ["wallet-payout-reversal", "2026-10-06T09:01:00.000Z"],
    ]);
  });

  it("keeps the summary account-scoped", async () => {
    await insertPayout("acct-1-payout", "acct-1", "failed", "2026-10-29T02:00:00.000Z");
    await insertPayout("acct-2-payout", "acct-2", "failed", "2026-10-29T03:00:00.000Z");
    const result = await listPayoutSummaryRows(pool, "acct-1");
    expect(result.items.map((row) => row.payout_id)).toEqual(["acct-1-payout"]);
    expect(result.total).toBe(1);
  });

  it("includes the failed payout at actionable position 60", async () => {
    await insertPayout("failed-tail", "acct-1", "failed", "2026-10-29T11:00:00.000Z");
    // Newer requested rows stay fresh at evaluatedAt, so the failed tail is the only blocked row.
    for (let index = 0; index < 59; index += 1) {
      const second = String(index).padStart(2, "0");
      await insertPayout(`requested-${second}`, "acct-1", "requested", `2026-10-29T11:50:${second}.000Z`);
    }

    const result = await listPayoutSummaryRows(pool, "acct-1");
    const summary = buildPayoutSummary({
      ...result,
      availability: { can_request: true, unavailable_reasons: [], unavailable_reason_details: [], paused_until: null },
      evaluatedAt: "2026-10-29T12:00:00.000Z",
    });

    expect(result.completeness).toEqual({ kind: "complete", total: 60 });
    expect(result.items.map((row) => row.payout_id)).toEqual([
      ...Array.from({ length: 59 }, (_, index) => `requested-${String(58 - index).padStart(2, "0")}`),
      "failed-tail",
    ]);
    expect(summary.blocked_payouts.map((row) => row.payout_id)).toEqual(["failed-tail"]);
  });

  it("excludes completed history from the actionable set and bounds it at the cap", async () => {
    for (let index = 0; index < 59; index += 1) {
      await insertPayout(
        `paid-${index}`,
        "acct-1",
        "completed",
        `2026-10-29T${String(index % 24).padStart(2, "0")}:00:00.000Z`,
      );
    }
    await insertPayout("failed-after-history", "acct-1", "failed", "2026-10-30T00:00:00.000Z");
    const result = await listPayoutSummaryRows(pool, "acct-1");
    expect(result.completeness).toEqual({ kind: "complete", total: 1 });
    expect(result.items.map((row) => row.payout_id)).toEqual(["failed-after-history"]);

    for (let index = 0; index < 250; index += 1) {
      await insertPayout(
        `requested-${index}`,
        "acct-1",
        "requested",
        `2026-11-01T${String(index % 24).padStart(2, "0")}:00:00.000Z`,
      );
    }
    const bounded = await listPayoutSummaryRows(pool, "acct-1");
    expect(bounded.completeness.kind).toBe("bounded-incomplete");
    expect(bounded.total).toBe(251);
  });
});
