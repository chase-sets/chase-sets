import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId, PaymentId } from "@chase-sets/primitives/typed-ids";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as settlementModule } from "../../../index";
import { createSettlementCheckoutBalanceCreditResolver } from "../api/balance-credit-hold-port";
import { balanceCreditHoldId } from "../domain/domain";
import { buildWalletProjectionHandlers } from "./projection";
import {
  getAccountActiveSpendHoldAmount,
  listExpiredActiveSpendHolds,
  listPendingCreditEntriesMaturedBy,
} from "./queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["settlement"] as const;
const now = "2026-07-05T18:00:00.000Z";

describeDb("settlement money maturity query persistence boundary", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>> | undefined;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(requireDatabaseBaseUrl(), contextNames, "money_maturity");
    await ensureMultiContextTestDatabases(requireDatabaseBaseUrl(), databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
    pool = pools.settlement;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ settlement: pool });
    await bootstrapContextDatabase(settlementModule, pool);
  });

  afterAll(async () => {
    if (pools) {
      await closeMultiContextTestPools(pools);
    }
  });

  it("keeps suspended spend holds out of expiry until expiry is set from original placement", async () => {
    const accountId = "acc_synthetic_suspended_hold" as AccountId;
    const suspended = "pay_synthetic_suspended" as PaymentId;
    const ordinary = "pay_synthetic_ordinary" as PaymentId;
    const competing = "pay_synthetic_competing" as PaymentId;
    const retired = "pay_synthetic_retired" as PaymentId;
    const context: EventStoreContext = {
      tenantId: "tnt_synthetic" as never,
      audit: { performedByUserId: "usr_synthetic" as never, forAccountId: accountId },
    };
    const { wallets } = settlementModule.createServices(pool, {});
    const resolver = createSettlementCheckoutBalanceCreditResolver(pool, undefined, undefined);
    await wallets.postEntry(
      {
        accountId,
        ledgerEntryId: "led_synthetic_suspended" as never,
        kind: "adjustment",
        direction: "credit",
        amount: "50.00",
      },
      context,
    );
    const placement = { buyerAccountId: accountId, currencyCode: "usd", requestedAmount: "10.00" };
    await resolver.placeSpendHold({ ...placement, paymentId: suspended, expiresAt: null }, context);
    await resolver.placeSpendHold({ ...placement, paymentId: ordinary }, context);
    await expect(
      resolver.placeSpendHold({ ...placement, paymentId: competing, requestedAmount: "50.00" }, context),
    ).resolves.toEqual({ heldAmount: "30.00" });
    expect((await wallets.loadWalletState(accountId)).heldBalanceAmount).toBe("50.00");
    await resolver.releaseSpendHold(
      { buyerAccountId: accountId, paymentId: competing, reason: "payment-cancelled" },
      context,
    );
    await expect(
      resolver.retireSpendHold({ buyerAccountId: accountId, paymentId: retired, reason: "payment-cancelled" }, context),
    ).resolves.toBe("retired");

    const eventStore = createPostgresEventStore({ pool });
    const handlers = buildWalletProjectionHandlers(pool);
    const streamId = `settlement.wallet-${accountId}`;
    let projected = 0;
    async function projectWallet() {
      const history = await eventStore.readStream({ streamId });
      for (const event of history.slice(projected)) await handlers[event.eventType]?.(toTransportEvent(event));
      projected = history.length;
      return history;
    }

    await projectWallet();
    const initial = await wallets.loadWalletState(accountId);
    expect(initial.heldBalanceAmount).toBe("20.00");
    const hold = initial.spendHolds.find((item) => item.paymentId === suspended)!;
    const ordinaryHold = initial.spendHolds.find((item) => item.paymentId === ordinary)!;
    const ttl = 72 * 60 * 60_000;
    expect(hold.expiresAt).toBeNull();
    expect(Date.parse(ordinaryHold.expiresAt!) - Date.parse(ordinaryHold.placedAt)).toBe(ttl);
    const future = new Date(Date.parse(ordinaryHold.placedAt) + ttl + 60_000).toISOString();
    expect((await listExpiredActiveSpendHolds(pool, { now: future })).map((item) => item.hold_id)).toEqual([
      ordinaryHold.holdId,
    ]);
    await expect(wallets.sweepExpiredSpendHolds({ now: future }, context)).resolves.toEqual({
      released: 1,
      skipped: 0,
    });
    await projectWallet();
    expect(await getAccountActiveSpendHoldAmount(pool, accountId)).toBe("10.00");
    const { rows } = await pool.query(
      `SELECT status, amount::text, expires_at FROM settlement_wallet_spend_holds WHERE hold_id = $1`,
      [balanceCreditHoldId(retired)],
    );
    expect(rows).toEqual([{ status: "released", amount: "0.00", expires_at: null }]);

    for (const paymentId of [ordinary, retired, suspended, suspended]) {
      await resolver.setSpendHoldExpiry({ buyerAccountId: accountId, paymentId }, context);
    }
    const history = await projectWallet();
    expect(history.filter((event) => event.eventType === "settlement.wallet.spend-hold-expiry-set.v1")).toHaveLength(1);
    const [eligible] = await listExpiredActiveSpendHolds(pool, { now: future });
    expect(eligible?.hold_id).toBe(hold.holdId);
    expect(new Date(eligible!.expires_at!).getTime()).toBe(Date.parse(hold.placedAt) + ttl);
    await expect(wallets.sweepExpiredSpendHolds({ now: future }, context)).resolves.toEqual({
      released: 1,
      skipped: 0,
    });
    await projectWallet();
    expect(await getAccountActiveSpendHoldAmount(pool, accountId)).toBe("0.00");
    expect((await wallets.loadWalletState(accountId)).heldBalanceAmount).toBe("0.00");
  });

  it("executes the money-maturity SQL predicate across risk, fulfillment, and support holds", async () => {
    await seedWallet("acc_trusted");
    await seedTrustedSeller("acc_trusted");
    await seedWallet("acc_default_risk");
    await seedWallet("acc_linked_risk");
    await seedTrustedSeller("acc_linked_risk", { sharedInstrumentClusterCount: 1 });
    // m108: review_count now reflects as-seller reviews only. A trusted,
    // unlinked account whose reputation is entirely buyer-role (a heavy buyer with
    // zero sales) still has review_count = 0 and must stay on the 7-day tier for
    // its first sales, isolating that conjunct from trusted_seller/link risk.
    await seedWallet("acc_trusted_buyer_only_reviews");
    await seedTrustedSeller("acc_trusted_buyer_only_reviews", { reviewCount: 0, averageRating: null });

    await seedMaturityCandidate({
      ledgerEntryId: "led_ready_default_risk_long",
      accountId: "acc_default_risk",
      orderId: "ord_ready_default_risk_long",
      amount: "40.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 8,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_ready_high_value_long",
      accountId: "acc_trusted",
      orderId: "ord_ready_high_value_long",
      amount: "250.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 8,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_ready_linked_account_long",
      accountId: "acc_linked_risk",
      orderId: "ord_ready_linked_account_long",
      amount: "40.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 8,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_ready_inactive_hold",
      accountId: "acc_trusted",
      orderId: "ord_ready_inactive_hold",
      amount: "65.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 8,
    });
    await seedSupportHold({
      supportRequestId: "sup_inactive",
      holdId: "hold_inactive",
      sellerAccountId: "acc_trusted",
      orderId: "ord_ready_inactive_hold",
      active: false,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_ready_fast_trusted",
      accountId: "acc_trusted",
      orderId: "ord_ready_fast_trusted",
      amount: "100.00",
      postedDaysAgo: 3,
      deliveredDaysAgo: 3,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_ready_rebate",
      accountId: "acc_trusted",
      orderId: "ord_ready_rebate",
      amount: "15.00",
      kind: "rebate",
      postedDaysAgo: 3,
      deliveredDaysAgo: 3,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_ready_balance_funded_long",
      accountId: "acc_trusted",
      orderId: "ord_ready_balance_funded_long",
      amount: "32.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 8,
      trustSignalEligible: false,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_blocked_balance_funded_short",
      accountId: "acc_trusted",
      orderId: "ord_blocked_balance_funded_short",
      amount: "36.00",
      postedDaysAgo: 3,
      deliveredDaysAgo: 3,
      trustSignalEligible: false,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_blocked_recent_post",
      accountId: "acc_trusted",
      orderId: "ord_blocked_recent_post",
      amount: "20.00",
      postedDaysAgo: 1,
      deliveredDaysAgo: 8,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_blocked_recent_delivery",
      accountId: "acc_trusted",
      orderId: "ord_blocked_recent_delivery",
      amount: "21.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 1,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_blocked_default_risk_short",
      accountId: "acc_default_risk",
      orderId: "ord_blocked_default_risk_short",
      amount: "35.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 3,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_blocked_high_value_short",
      accountId: "acc_trusted",
      orderId: "ord_blocked_high_value_short",
      amount: "250.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 3,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_blocked_linked_account_short",
      accountId: "acc_linked_risk",
      orderId: "ord_blocked_linked_account_short",
      amount: "40.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 3,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_blocked_zero_fee_locked_short",
      accountId: "acc_trusted",
      orderId: "ord_blocked_zero_fee_locked_short",
      amount: "38.00",
      postedDaysAgo: 3,
      deliveredDaysAgo: 3,
      trustSignalEligible: false,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_blocked_support_hold",
      accountId: "acc_trusted",
      orderId: "ord_blocked_support_hold",
      amount: "70.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 8,
    });
    await seedSupportHold({
      supportRequestId: "sup_active",
      holdId: "hold_active",
      sellerAccountId: "acc_trusted",
      orderId: "ord_blocked_support_hold",
      active: true,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_blocked_available",
      accountId: "acc_trusted",
      orderId: "ord_blocked_available",
      amount: "45.00",
      fundsStatus: "available",
      postedDaysAgo: 8,
      deliveredDaysAgo: 8,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_blocked_debit",
      accountId: "acc_trusted",
      orderId: "ord_blocked_debit",
      amount: "12.00",
      direction: "debit",
      postedDaysAgo: 8,
      deliveredDaysAgo: 8,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_blocked_kind",
      accountId: "acc_trusted",
      orderId: "ord_blocked_kind",
      amount: "12.00",
      kind: "adjustment",
      postedDaysAgo: 8,
      deliveredDaysAgo: 8,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_blocked_buyer_only_reviews_short",
      accountId: "acc_trusted_buyer_only_reviews",
      orderId: "ord_blocked_buyer_only_reviews_short",
      amount: "40.00",
      postedDaysAgo: 3,
      deliveredDaysAgo: 3,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_ready_buyer_only_reviews_long",
      accountId: "acc_trusted_buyer_only_reviews",
      orderId: "ord_ready_buyer_only_reviews_long",
      amount: "40.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 8,
    });

    await expect(
      listPendingCreditEntriesMaturedBy(pool, {
        now,
        baseClearanceDays: 2,
        extendedClearanceDays: 7,
        highValueThresholdAmount: "250.00",
      }),
    ).resolves.toEqual([
      expect.objectContaining({ ledger_entry_id: "led_ready_balance_funded_long" }),
      expect.objectContaining({ ledger_entry_id: "led_ready_buyer_only_reviews_long" }),
      expect.objectContaining({ ledger_entry_id: "led_ready_default_risk_long" }),
      expect.objectContaining({ ledger_entry_id: "led_ready_high_value_long" }),
      expect.objectContaining({ ledger_entry_id: "led_ready_inactive_hold" }),
      expect.objectContaining({ ledger_entry_id: "led_ready_linked_account_long" }),
      expect.objectContaining({ ledger_entry_id: "led_ready_fast_trusted" }),
      expect.objectContaining({ ledger_entry_id: "led_ready_rebate" }),
    ]);
  });

  it("claims matured entries with persisted work-claim ownership", async () => {
    await seedWallet("acc_trusted");
    await seedTrustedSeller("acc_trusted");
    await seedMaturityCandidate({
      ledgerEntryId: "led_claim_first",
      accountId: "acc_trusted",
      orderId: "ord_claim_first",
      amount: "30.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 8,
    });
    await seedMaturityCandidate({
      ledgerEntryId: "led_claim_second",
      accountId: "acc_trusted",
      orderId: "ord_claim_second",
      amount: "31.00",
      postedDaysAgo: 8,
      deliveredDaysAgo: 8,
    });

    const clearancePolicy = {
      baseClearanceDays: 2,
      extendedClearanceDays: 7,
      highValueThresholdAmount: "250.00",
    };

    await expect(
      listPendingCreditEntriesMaturedBy(pool, {
        now,
        ...clearancePolicy,
        claimOwnerId: "worker-a",
        claimTtlMs: 120_000,
        limit: 1,
      }),
    ).resolves.toEqual([expect.objectContaining({ ledger_entry_id: "led_claim_first" })]);
    await expect(
      listPendingCreditEntriesMaturedBy(pool, {
        now,
        ...clearancePolicy,
        claimOwnerId: "worker-b",
        claimTtlMs: 120_000,
        limit: 10,
      }),
    ).resolves.toEqual([expect.objectContaining({ ledger_entry_id: "led_claim_second" })]);
    await expect(
      listPendingCreditEntriesMaturedBy(pool, {
        now,
        ...clearancePolicy,
        claimOwnerId: "worker-a",
        claimTtlMs: 120_000,
        limit: 10,
      }),
    ).resolves.toEqual([expect.objectContaining({ ledger_entry_id: "led_claim_first" })]);
  });

  it("changes maturity results when the clearance policy window is revised", async () => {
    await seedWallet("acc_trusted");
    await seedTrustedSeller("acc_trusted");
    await seedMaturityCandidate({
      ledgerEntryId: "led_revised_window_candidate",
      accountId: "acc_trusted",
      orderId: "ord_revised_window_candidate",
      amount: "40.00",
      postedDaysAgo: 3,
      deliveredDaysAgo: 3,
    });

    // Under the launch policy (2-day base window) a 3-day-old posted/delivered
    // entry has already matured.
    await expect(
      listPendingCreditEntriesMaturedBy(pool, {
        now,
        baseClearanceDays: 2,
        extendedClearanceDays: 7,
        highValueThresholdAmount: "250.00",
      }),
    ).resolves.toEqual([expect.objectContaining({ ledger_entry_id: "led_revised_window_candidate" })]);

    // A revised, longer base window (documented operator behavior: the query
    // evaluates at run time, so a widened window applies to already-posted
    // entries too) pushes the same entry back out of the matured set.
    await expect(
      listPendingCreditEntriesMaturedBy(pool, {
        now,
        baseClearanceDays: 5,
        extendedClearanceDays: 7,
        highValueThresholdAmount: "250.00",
      }),
    ).resolves.toEqual([]);
  });

  it("payout review hold alone governs extended clearance", async () => {
    // Each account is a trusted, reviewed, unlinked seller with no other extended-clearance trigger.
    const cases = [
      { accountId: "acc_hold_control", matures: true },
      { accountId: "acc_badge_only_empty_stream", manualPayoutReview: true, matures: true },
      { accountId: "acc_hold_active", hold: true, projectedVersion: 1, streamVersion: 1, matures: false },
      {
        accountId: "acc_hold_released_badged",
        manualPayoutReview: true,
        projectedVersion: 2,
        streamVersion: 2,
        matures: true,
      },
      {
        accountId: "acc_hold_tombstone_badged",
        manualPayoutReview: true,
        projectedVersion: 1,
        streamVersion: 1,
        matures: true,
      },
      { accountId: "acc_hold_placed_unprojected", streamVersion: 1, matures: false },
      { accountId: "acc_hold_released_unprojected", hold: true, projectedVersion: 1, streamVersion: 2, matures: false },
    ];
    for (const holdCase of cases) {
      await seedWallet(holdCase.accountId);
      await seedTrustedSeller(holdCase.accountId, {
        manualPayoutReview: holdCase.manualPayoutReview,
        payoutReviewHold: holdCase.hold,
        payoutReviewHoldStreamVersion: holdCase.projectedVersion,
      });
      if (holdCase.streamVersion) {
        await pool.query(
          `INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES ($1, $2, $3)`,
          [`settlement.payout-review-hold-${holdCase.accountId}`, holdCase.streamVersion, now],
        );
      }
      await seedMaturityCandidate({
        ledgerEntryId: `led_${holdCase.accountId}`,
        accountId: holdCase.accountId,
        orderId: `ord_${holdCase.accountId}`,
        amount: "40.00",
        postedDaysAgo: 3,
        deliveredDaysAgo: 3,
      });
    }
    const clearancePolicy = { now, baseClearanceDays: 2, extendedClearanceDays: 7, highValueThresholdAmount: "250.00" };
    const matured = cases
      .filter((holdCase) => holdCase.matures)
      .map((holdCase) => `led_${holdCase.accountId}`)
      .sort();
    const ids = (rows: readonly { ledger_entry_id: string }[]) => rows.map((row) => row.ledger_entry_id).sort();

    expect(ids(await listPendingCreditEntriesMaturedBy(pool, clearancePolicy))).toEqual(matured);
    expect(
      ids(
        await listPendingCreditEntriesMaturedBy(pool, {
          ...clearancePolicy,
          claimOwnerId: "worker-hold",
          claimTtlMs: 120_000,
        }),
      ),
    ).toEqual(matured);
  });

  it.each([
    ["unclaimed", {}],
    ["claimed", { claimOwnerId: "worker-reads", claimTtlMs: 120_000 }],
  ])("reads a large wallet a fixed number of times, not once per pending credit (%s)", async (_case, claim) => {
    // Every fourth order still has its sale pending. Of those, one in ten is held, half of these
    // holds have been released, and one in ten is refunded.
    const orders = 2_000;
    await seedWallet("acc_large");
    await seedTrustedSeller("acc_large");
    await pool.query(
      `INSERT INTO settlement_ledger_entry_pages (
         ledger_entry_id, account_id, kind, direction, amount, currency_code, funds_status,
         order_id, payment_id, posted_at, updated_at
       )
       SELECT 'led_' || entry.kind || '_' || n, 'acc_large', entry.kind, entry.direction, 40, 'USD',
         CASE WHEN n % 4 = 0 AND entry.direction = 'credit' THEN 'pending' ELSE 'available' END,
         'ord_' || n, 'pay_' || n, $2, $2
       FROM generate_series(1, $1::int) n
       JOIN (VALUES ('sale', 'credit'), ('refund', 'debit')) AS entry (kind, direction)
         ON entry.kind = 'sale' OR n % 40 = 4`,
      [orders, daysAgo(20)],
    );
    await pool.query(
      `INSERT INTO settlement_order_fulfillment_sources (
         shipment_id, order_id, buyer_account_id, seller_account_id, status, created_at, updated_at, delivered_at
       )
       SELECT 'shp_' || n, 'ord_' || n, 'buyer_1', 'acc_large', 'delivered', $2, $2, $2
       FROM generate_series(1, $1::int) n`,
      [orders, daysAgo(15)],
    );
    await pool.query(
      `INSERT INTO settlement_order_trust_signal_sources (order_id, seller_account_id, trust_signal_eligible, updated_at)
       SELECT 'ord_' || n, 'acc_large', TRUE, $2 FROM generate_series(1, $1::int) n`,
      [orders, daysAgo(20)],
    );
    await pool.query(
      `INSERT INTO settlement_support_holds (
         support_request_id, hold_id, order_id, buyer_account_id, seller_account_id, flow_type, status, active,
         opened_at, updated_at
       )
       SELECT 'sup_' || n, 'hold_' || n, 'ord_' || n, 'buyer_1', 'acc_large', 'order', 'open', TRUE, $2, $2
       FROM generate_series(1, $1::int) n
       WHERE n % 40 = 0`,
      [orders, daysAgo(9)],
    );
    await pool.query(
      `INSERT INTO settlement_support_hold_releases (support_request_id, release_reason, released_at)
       SELECT 'sup_' || n, 'support-refund-posted', $2 FROM generate_series(1, $1::int) n WHERE n % 80 = 0`,
      [orders, daysAgo(8)],
    );
    await pool.query(
      `ANALYZE settlement_ledger_entry_pages, settlement_order_fulfillment_sources,
         settlement_order_trust_signal_sources, settlement_account_risk_sources, settlement_support_holds,
         settlement_support_hold_releases`,
    );

    const statements: { sql: string; values: readonly unknown[] }[] = [];
    const recording = {
      query: (sql: string, values: readonly unknown[] = []) => {
        statements.push({ sql, values });
        return pool.query(sql, values);
      },
    } as unknown as PgTransactionalPool;
    const due = await listPendingCreditEntriesMaturedBy(recording, {
      now,
      baseClearanceDays: 2,
      extendedClearanceDays: 7,
      highValueThresholdAmount: "250.00",
      limit: 1_000,
      ...claim,
    });
    expect(due).toHaveLength(475);

    expect(statements).toHaveLength(1);
    const explained = await pool.query<{ "QUERY PLAN": readonly [{ Plan: PlanNode }] }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${statements[0]!.sql}`,
      statements[0]!.values,
    );
    const { rows } = await pool.query<{ entries: number }>(
      "SELECT count(*)::int AS entries FROM settlement_ledger_entry_pages",
    );
    const wallets = ledgerRowsRead(explained.rows[0]!["QUERY PLAN"][0].Plan) / rows[0]!.entries;
    // Reading it once for each of the 500 pending credits would make this about 500.
    expect(wallets).toBeLessThan(20);
  });

  async function seedWallet(accountId: string) {
    await pool.query(
      `INSERT INTO settlement_wallet_pages (
         account_id,
         currency_code,
         pending_balance_amount,
         available_balance_amount,
         total_credited_amount,
         total_debited_amount,
         opened_at,
         updated_at
       ) VALUES ($1, 'USD', 0, 0, 0, 0, $2, $2)`,
      [accountId, daysAgo(30)],
    );
  }

  async function seedTrustedSeller(
    accountId: string,
    risk: {
      sharedInstrumentClusterCount?: number;
      sharedAddressClusterCount?: number;
      reviewCount?: number;
      averageRating?: number | null;
      manualPayoutReview?: boolean;
      payoutReviewHold?: boolean;
      payoutReviewHoldStreamVersion?: number;
    } = {},
  ) {
    const reviewCount = risk.reviewCount ?? 4;
    const averageRating = risk.averageRating === undefined ? 4.75 : risk.averageRating;
    await pool.query(
      `INSERT INTO settlement_account_risk_sources (
         account_id,
         account_created_at,
         trusted_seller,
         manual_payout_review,
         payout_review_hold,
         payout_review_hold_stream_version,
         shared_instrument_cluster_count,
         shared_address_cluster_count,
         review_count,
         average_rating,
         updated_at
       ) VALUES ($1, $2, TRUE, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        accountId,
        daysAgo(365),
        risk.manualPayoutReview ?? false,
        risk.payoutReviewHold ?? false,
        risk.payoutReviewHoldStreamVersion ?? 0,
        risk.sharedInstrumentClusterCount ?? 0,
        risk.sharedAddressClusterCount ?? 0,
        reviewCount,
        averageRating,
        now,
      ],
    );
  }

  async function seedMaturityCandidate(params: {
    ledgerEntryId: string;
    accountId: string;
    orderId: string;
    amount: string;
    kind?: string;
    direction?: string;
    fundsStatus?: string;
    postedDaysAgo: number;
    deliveredDaysAgo: number;
    trustSignalEligible?: boolean;
  }) {
    await pool.query(
      `INSERT INTO settlement_ledger_entry_pages (
         ledger_entry_id,
         account_id,
         kind,
         direction,
         amount,
         currency_code,
         funds_status,
         order_id,
         payment_id,
         payout_id,
         description,
         posted_at,
         available_at,
         updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'USD', $6, $7, 'pay_' || $7, NULL, NULL, $8, NULL, $8)`,
      [
        params.ledgerEntryId,
        params.accountId,
        params.kind ?? "sale",
        params.direction ?? "credit",
        params.amount,
        params.fundsStatus ?? "pending",
        params.orderId,
        daysAgo(params.postedDaysAgo),
      ],
    );
    await pool.query(
      `INSERT INTO settlement_order_fulfillment_sources (
         shipment_id,
         order_id,
         buyer_account_id,
         seller_account_id,
         status,
         created_at,
         updated_at,
         dispatched_at,
         delivered_at,
         last_stream_version
       ) VALUES ($1, $2, 'buyer_1', $3, 'delivered', $4, $5, $4, $5, 1)`,
      [`shp_${params.orderId}`, params.orderId, params.accountId, daysAgo(20), daysAgo(params.deliveredDaysAgo)],
    );
    await pool.query(
      `INSERT INTO settlement_order_trust_signal_sources (
         order_id,
         seller_account_id,
         trust_signal_eligible,
         updated_at
       ) VALUES ($1, $2, $3, $4)`,
      [params.orderId, params.accountId, params.trustSignalEligible ?? true, daysAgo(params.postedDaysAgo)],
    );
  }

  async function seedSupportHold(params: {
    supportRequestId: string;
    holdId: string;
    sellerAccountId: string;
    orderId: string;
    active: boolean;
  }) {
    await pool.query(
      `INSERT INTO settlement_support_holds (
         support_request_id,
         hold_id,
         order_id,
         buyer_account_id,
         seller_account_id,
         flow_type,
         status,
         active,
         opened_at,
         updated_at,
         released_at,
         release_reason,
         last_stream_version
       ) VALUES ($1, $2, $3, 'buyer_1', $4, 'order', $5, $6, $7, $7, $8, $9, 1)`,
      [
        params.supportRequestId,
        params.holdId,
        params.orderId,
        params.sellerAccountId,
        params.active ? "open" : "released",
        params.active,
        daysAgo(9),
        params.active ? null : daysAgo(4),
        params.active ? null : "resolved",
      ],
    );
  }
});

type PlanNode = Readonly<{
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  Plans?: readonly PlanNode[];
}>;

/** How many ledger rows the plan's scans fetched, whether or not a filter then dropped them. */
function ledgerRowsRead(node: PlanNode): number {
  const own =
    node["Relation Name"] === "settlement_ledger_entry_pages"
      ? (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"]
      : 0;
  return (node.Plans ?? []).reduce((sum, child) => sum + ledgerRowsRead(child), own);
}

function requireDatabaseBaseUrl(): string {
  if (!databaseBaseUrl) {
    throw new Error("TEST_DATABASE_URL is required for settlement money maturity DB tests.");
  }

  return databaseBaseUrl;
}

function daysAgo(days: number): string {
  return new Date(Date.parse(now) - days * 24 * 60 * 60 * 1000).toISOString();
}
