import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { AccountId, PaymentId } from "@chase-sets/primitives/typed-ids";
import { module as settlementModule } from "../../../index";
import { addMoney } from "../../../support/runtime-support/common";
import { createSettlementServices } from "../../../support/runtime-support/services";
import { queryLiabilitySnapshot } from "../../liability-reconciliation/read-model/liability-reconciliation";
import {
  applyKeptWalletFundingFacts,
  buildSettlementWalletFundingSourceHandlers,
  createKeptWalletFundingFactStore,
} from "../integrations/wallet-funding-source/wallet-funding-source-projection";
import { buildWalletProjectionHandlers } from "../read-model/projection";
import { listOpenPrepaidItems } from "../read-model/queries";
import { createSettlementPrepaidRefundAuthority } from "./prepaid-refund-authority";

// Exercised against a real Postgres sandbox (TEST_DATABASE_URL), never mocked: the wallet stream's
// compare-and-set append and the read model's SQL are the things under test.
const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

const SELLER = "acc_prepaid_seller" as AccountId;
const OTHER = "acc_prepaid_other" as AccountId;
const AT = "2026-12-01T00:00:00.000Z";
const context = {
  tenantId: "tnt_prepaid" as never,
  audit: { performedByUserId: "usr_prepaid" as never, forAccountId: SELLER as never },
};

describeDb("Prepaid Balance on real Postgres", () => {
  let pools: Readonly<Record<"settlement", PgTransactionalPool>>;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    // Services built from a pool read the deployment setting, which is off by default.
    vi.stubEnv("SETTLEMENT_PREPAID_BALANCE_ENABLED", "true");
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["settlement"], "prepaid_balance");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.settlement;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ settlement: pool });
    await pool.query(settlementModule.schemaSql);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pools) await closeMultiContextTestPools(pools);
  });

  const wallets = () => createSettlementServices(pool).wallets;

  const fund = (fundingId: string, requestedAmount: string, accountId = SELLER) =>
    wallets().creditPrepaidFunding(
      {
        accountId,
        fundingId,
        requestedAmount,
        feeAmount: "0.89",
        grossAmount: addMoney(requestedAmount, "0.89"),
        currencyCode: "usd",
        capturedAt: AT,
      },
      context,
    );

  const earn = (amount: string, accountId = SELLER) =>
    wallets().postEntry(
      {
        accountId,
        ledgerEntryId: `led_earned_${accountId}_${amount}` as never,
        kind: "sale",
        direction: "credit",
        amount,
        currencyCode: "usd",
        fundsStatus: "available",
        postedAt: AT,
      },
      context,
    );

  const refundOf = (fundingId: string, refundId: string, amount: string) => ({
    accountId: SELLER,
    fundingId,
    refundId,
    amount,
    currencyCode: "usd" as const,
  });

  /** Applies the account's whole wallet stream to the read model, as the projector does, any number of times. */
  async function project(accountId: AccountId = SELLER) {
    const events = await readCompleteStream(createPostgresEventStore({ pool }), {
      streamId: `settlement.wallet-${accountId}`,
    });
    const handlers = buildWalletProjectionHandlers(pool);
    for (const event of events) {
      await handlers[event.eventType]!(buildTransportEvent(event.eventType, event.payload), { db: pool });
    }
    return events;
  }

  async function readModel(accountId: AccountId = SELLER) {
    const wallet = await pool.query<{ prepaid: string; available: string; pending: string }>(
      `SELECT prepaid_balance_amount::text AS prepaid,
              available_balance_amount::text AS available,
              pending_balance_amount::text AS pending
       FROM settlement_wallet_pages WHERE account_id = $1`,
      [accountId],
    );
    const entries = await pool.query<{ kind: string; direction: string; amount: string; funds_status: string }>(
      `SELECT kind, direction, amount::text AS amount, funds_status, prepaid_amount::text AS prepaid_amount
       FROM settlement_ledger_entry_pages WHERE account_id = $1 ORDER BY ledger_entry_id`,
      [accountId],
    );
    return { wallet: wallet.rows[0]!, entries: entries.rows };
  }

  it("credits a funding once and counts it as liability, apart from earnings", async () => {
    await Promise.allSettled([fund("wfp_1", "25.00"), fund("wfp_1", "25.00"), fund("wfp_1", "25.00")]);
    await fund("wfp_1", "25.00");
    await earn("40.00");
    await earn("7.00", OTHER);

    const state = await wallets().loadWalletState(SELLER);
    expect(state.prepaidLots).toHaveLength(1);
    expect(state.prepaidBalanceAmount).toBe("25.00");
    expect(state.availableBalanceAmount).toBe("40.00");

    await project();
    await project();
    await project(OTHER);
    expect((await readModel()).wallet).toEqual({ prepaid: "25.00", available: "40.00", pending: "0.00" });
    expect((await readModel()).entries).toContainEqual(
      expect.objectContaining({
        kind: "wallet-funding",
        direction: "credit",
        amount: "25.00",
        funds_status: "prepaid",
      }),
    );
    // The other account's row is untouched by this account's funding.
    expect((await readModel(OTHER)).wallet).toEqual({ prepaid: "0.00", available: "7.00", pending: "0.00" });
    expect((await wallets().getWallet(SELLER)).prepaid_balance_amount).toBe("25.00");
    // The platform owes all of it: $25 added, $40 and $7 earned.
    expect((await queryLiabilitySnapshot(pool, "usd")).walletLiabilityAmount).toBe("72.00");
  });

  it("never pays added funds out (control: a payout that reaches into them is refused)", async () => {
    await fund("wfp_1", "25.00");
    await earn("40.00");
    const payout = (ledgerEntryId: string, amount: string) =>
      wallets().postEntry(
        {
          accountId: SELLER,
          ledgerEntryId: ledgerEntryId as never,
          kind: "payout",
          direction: "debit",
          amount,
          currencyCode: "usd",
          fundsStatus: "available",
          postedAt: AT,
        },
        context,
      );

    await expect(payout("led_payout_over", "40.01")).rejects.toThrow("Available balance is too low");
    await expect(payout("led_payout_all", "65.00")).rejects.toThrow("Available balance is too low");
    await payout("led_payout", "40.00");

    await project();
    expect((await readModel()).wallet).toEqual({ prepaid: "25.00", available: "0.00", pending: "0.00" });
    expect((await queryLiabilitySnapshot(pool, "usd")).walletLiabilityAmount).toBe("25.00");
  });

  it.each([
    ["hold first", true],
    ["refund first", false],
  ])("gives racing spend holds and refunds each cent once (%s)", async (_name, holdFirst) => {
    await fund("wfp_1", "20.00");
    const hold = (holdId: string, amount: string) =>
      wallets().placeSpendHold({ accountId: SELLER, holdId, paymentId: `pay_${holdId}` as PaymentId, amount }, context);
    const reserve = (refundId: string, amount: string) =>
      wallets().reservePrepaidRefund(refundOf("wfp_1", refundId, amount), context);
    const holds = [() => hold("hold_1", "12.00"), () => hold("hold_2", "12.00")];
    const refunds = [() => reserve("wfr_1", "12.00"), () => reserve("wfr_2", "12.00")];

    await Promise.all((holdFirst ? [...holds, ...refunds] : [...refunds, ...holds]).map((attempt) => attempt()));

    const detail = await wallets().getPrepaidBalance(SELLER);
    const lot = detail.lots[0]!;
    // Four requests for $12 each against $20: what was granted never exceeds the lot.
    const granted = Number(lot.heldAmount) + Number(lot.reservedForRefundAmount);
    expect(granted).toBeLessThanOrEqual(20);
    expect(granted).toBeGreaterThanOrEqual(12);
    expect(Number(lot.spendableAmount)).toBeCloseTo(20 - granted, 2);
    expect(lot.remainingAmount).toBe("20.00");
  });

  it("refunds only through a reservation (control: a paid refund with none debits nothing)", async () => {
    await fund("wfp_1", "25.00");
    const authority = createSettlementPrepaidRefundAuthority(pool);
    const identity = { ...refundOf("wfp_1", "wfr_1", "10.00"), accountId: SELLER as string };
    const paid = (reservationId: string, refundId = "wfr_1") => ({
      ...identity,
      refundId,
      reservationId,
      processorRefundReference: "re_1",
      processorPaymentReference: "pi_1",
      factId: `fact_${refundId}`,
    });

    await expect(authority.commit(paid("prr_wfp_1_wfr_9", "wfr_9"))).rejects.toThrow(
      "prepaid_refund_commit_exception:reservation-missing",
    );
    expect((await wallets().loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");

    const reserved = await Promise.all([authority.reserve(identity), authority.reserve(identity)]);
    expect(reserved[0]).toEqual(reserved[1]);
    if (reserved[0]!.outcome !== "reserved") throw new Error("expected a reservation");
    const reservationId = reserved[0]!.reservation.reservationId;
    expect(await Promise.all([authority.commit(paid(reservationId)), authority.commit(paid(reservationId))])).toEqual([
      { outcome: "committed" },
      { outcome: "committed" },
    ]);

    await project();
    await project();
    const read = await readModel();
    expect(read.wallet).toEqual({ prepaid: "15.00", available: "0.00", pending: "0.00" });
    expect(read.entries.filter((entry) => entry.kind === "wallet-funding-refund")).toEqual([
      expect.objectContaining({ direction: "debit", amount: "10.00", funds_status: "prepaid" }),
    ]);
    const detail = await wallets().getPrepaidBalance(SELLER);
    expect(detail.refundExceptions).toEqual([
      expect.objectContaining({ refundId: "wfr_9", reason: "reservation-missing" }),
    ]);
    expect((await queryLiabilitySnapshot(pool, "usd")).walletLiabilityAmount).toBe("15.00");
  });

  it("takes a lost dispute and its fee back once (control: the fee is its own debit)", async () => {
    await fund("wfp_1", "25.00");
    await earn("40.00");
    const lost = () =>
      wallets().recordPrepaidDisputeLost(
        {
          accountId: SELLER,
          disputeId: "dp_1",
          fundingId: "wfp_1",
          disputeAmount: "25.89",
          disputeFeeAmount: "15.00",
          currencyCode: "usd",
          recordedAt: AT,
        },
        context,
      );
    await Promise.allSettled([lost(), lost(), lost()]);
    await lost();

    const state = await wallets().loadWalletState(SELLER);
    expect(state.prepaidBalanceAmount).toBe("0.00");
    // $40.00 earned, less the $0.89 the lot could not cover, less the $15.00 fee.
    expect(state.availableBalanceAmount).toBe("24.11");

    await project();
    await project();
    const read = await readModel();
    expect(read.wallet).toEqual({ prepaid: "0.00", available: "24.11", pending: "0.00" });
    expect(read.entries.filter((entry) => entry.kind === "fee")).toEqual([
      expect.objectContaining({ direction: "debit", amount: "15.00" }),
    ]);
    expect(
      read.entries
        .filter((entry) => entry.kind === "wallet-funding-clawback")
        .map((entry) => [entry.amount, entry.funds_status])
        .sort(),
    ).toEqual([
      ["0.89", "available"],
      ["25.00", "prepaid"],
    ]);
    expect((await queryLiabilitySnapshot(pool, "usd")).walletLiabilityAmount).toBe("24.11");
  });

  it("rebuilds the same read model from the stream after the tables are emptied", async () => {
    await fund("wfp_1", "10.00");
    await fund("wfp_2", "20.00");
    await earn("5.00");
    await wallets().placeSpendHold(
      { accountId: SELLER, holdId: "hold_1", paymentId: "pay_1" as PaymentId, amount: "12.00" },
      context,
    );
    await wallets().postEntry(
      {
        accountId: SELLER,
        ledgerEntryId: "led_spend" as never,
        kind: "platform-purchase",
        direction: "debit",
        amount: "12.00",
        currencyCode: "usd",
        fundsStatus: "available",
        postedAt: AT,
        spendHoldId: "hold_1",
      },
      context,
    );
    await wallets().releaseSpendHold({ accountId: SELLER, holdId: "hold_1", reason: "payment-captured" }, context);
    await wallets().reservePrepaidRefund(refundOf("wfp_2", "wfr_1", "8.00"), context);
    await wallets().commitPrepaidRefund(
      { ...refundOf("wfp_2", "wfr_1", "8.00"), reservationId: "prr_wfp_2_wfr_1", factId: "fact_1" },
      context,
    );

    await project();
    const first = await readModel();
    expect(first.wallet).toEqual({ prepaid: "10.00", available: "5.00", pending: "0.00" });

    await pool.query("TRUNCATE settlement_wallet_pages, settlement_ledger_entry_pages, settlement_wallet_spend_holds");
    await project();
    expect(await readModel()).toEqual(first);
    const state = await wallets().loadWalletState(SELLER);
    expect([state.prepaidBalanceAmount, state.availableBalanceAmount]).toEqual(["10.00", "5.00"]);
  });

  it("shows open refunds, refund exceptions and lost disputes to an operator and closes them once", async () => {
    await fund("wfp_1", "10.00");
    await fund("wfp_2", "20.00");
    await wallets().reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "4.00"), context);
    // A paid refund that matches no reservation debits nothing and stays open for an operator.
    await wallets().commitPrepaidRefund(
      { ...refundOf("wfp_2", "wfr_9", "3.00"), reservationId: "prr_wfp_2_wfr_9", factId: "fact_9" },
      context,
    );
    // The lost dispute waits: the refund reservation still sets money aside in its lot.
    await wallets().recordPrepaidDisputeLost(
      {
        accountId: SELLER,
        disputeId: "dp_1",
        fundingId: "wfp_1",
        disputeAmount: "10.89",
        disputeFeeAmount: "15.00",
        currencyCode: "usd",
        recordedAt: AT,
      },
      context,
    );

    await project();
    await project();
    const open = await listOpenPrepaidItems(pool);
    expect(open.total).toBe(3);
    expect(open.items.map((item) => [item.item_kind, item.status, item.amount]).sort()).toEqual([
      ["dispute", "pending", "10.89"],
      ["refund-exception", "open", "3.00"],
      ["refund-reservation", "active", "4.00"],
    ]);
    expect(open.items.find((item) => item.item_kind === "dispute")?.fee_amount).toBe("15.00");
    expect(open.items.find((item) => item.item_kind === "refund-exception")?.reason).toBe("reservation-missing");

    // The refund is paid, so nothing reserved before the dispute depends on the lot any more.
    await wallets().commitPrepaidRefund(
      { ...refundOf("wfp_1", "wfr_1", "4.00"), reservationId: "prr_wfp_1_wfr_1", factId: "fact_1" },
      context,
    );
    await project();
    await project();
    const left = await listOpenPrepaidItems(pool);
    // Only the exception is left: an operator has to settle it by hand.
    expect(left.items.map((item) => item.item_kind)).toEqual(["refund-exception"]);
    const closed = await pool.query<{ item_kind: string; status: string; closed: boolean }>(
      `SELECT item_kind, status, closed_at IS NOT NULL AS closed
       FROM settlement_wallet_prepaid_items WHERE status NOT IN ('active', 'open', 'pending')
       ORDER BY item_kind`,
    );
    expect(closed.rows).toEqual([
      { item_kind: "dispute", status: "applied", closed: true },
      { item_kind: "refund-reservation", status: "committed", closed: true },
    ]);
  });

  it("keeps a funding fact while turned off, writes nothing, and credits it once when turned on", async () => {
    const kept = createKeptWalletFundingFactStore(pool);
    const handlers = buildSettlementWalletFundingSourceHandlers(wallets(), kept);
    const captured = (fundingId: string, sequence: number) =>
      buildTransportEvent(
        "payments.wallet-funding-captured",
        {
          fundingId,
          accountId: SELLER,
          requestedAmount: "25.00",
          feeAmount: "0.89",
          grossAmount: "25.89",
          currencyCode: "usd",
          processorPaymentReference: `pi_${fundingId}`,
          occurredAt: AT,
        },
        {
          id: `evt_kept_${sequence}`,
          streamId: `payments.wallet-funding-${fundingId}`,
          streamVersion: 1,
          globalPosition: String(sequence),
          tenantId: context.tenantId,
          audit: context.audit,
          trace: {},
          timing: { occurredAt: AT, recordedAt: AT },
        },
      );
    const deliver = (event: ReturnType<typeof captured>) => handlers[event.type]!(event);
    const prepaidEvents = async () =>
      (
        await readCompleteStream(createPostgresEventStore({ pool }), { streamId: `settlement.wallet-${SELLER}` })
      ).filter((event) => event.eventType.startsWith("settlement.wallet.prepaid-"));

    vi.stubEnv("SETTLEMENT_PREPAID_BALANCE_ENABLED", "false");
    try {
      const first = captured("wfp_kept_1", 1);
      await deliver(first);
      await deliver(first);
      await deliver(captured("wfp_kept_2", 2));
      expect(await kept.count()).toBe(2);
      expect(await prepaidEvents()).toEqual([]);
      expect((await listOpenPrepaidItems(pool)).kept_funding_fact_count).toBe(2);
      // Still off: the catch-up applies nothing.
      expect(await applyKeptWalletFundingFacts(wallets(), kept, { limit: 10 })).toEqual({
        applied: 0,
        held: 0,
        failed: 0,
      });
      expect(await kept.count()).toBe(2);
    } finally {
      vi.stubEnv("SETTLEMENT_PREPAID_BALANCE_ENABLED", "true");
    }

    // Two workers start at once after it is turned on. Each funding is still credited once.
    await Promise.all([
      applyKeptWalletFundingFacts(wallets(), kept, { limit: 10 }),
      applyKeptWalletFundingFacts(wallets(), kept, { limit: 10 }),
    ]);
    expect(await kept.count()).toBe(0);
    expect((await prepaidEvents()).map((event) => event.eventType)).toEqual([
      "settlement.wallet.prepaid-funded.v1",
      "settlement.wallet.prepaid-funded.v1",
    ]);
    const state = await wallets().loadWalletState(SELLER);
    expect(state.prepaidLots.map((lot) => lot.fundingId)).toEqual(["wfp_kept_1", "wfp_kept_2"]);
    expect(state.prepaidBalanceAmount).toBe("50.00");
  });

  // Wallet Funding facts as Payments publishes them, delivered to the reaction in the order built.
  let factSequence = 0;
  const fundingFact = (
    type: string,
    fundingId: string,
    requestedAmount: string,
    extra: Record<string, unknown> = {},
  ) => {
    factSequence += 1;
    return buildTransportEvent(
      type,
      {
        fundingId,
        accountId: SELLER,
        requestedAmount,
        feeAmount: "0.89",
        grossAmount: addMoney(requestedAmount, "0.89"),
        currencyCode: "usd",
        processorPaymentReference: `pi_${fundingId}`,
        occurredAt: AT,
        ...extra,
      },
      {
        id: `evt_fact_${factSequence}`,
        streamId: `payments.wallet-funding-${fundingId}`,
        streamVersion: factSequence,
        globalPosition: String(factSequence),
        tenantId: context.tenantId,
        audit: context.audit,
        trace: {},
        timing: { occurredAt: AT, recordedAt: AT },
      },
    );
  };
  const capturedFact = (fundingId: string, requestedAmount: string) =>
    fundingFact("payments.wallet-funding-captured", fundingId, requestedAmount);
  const refundedFact = (fundingId: string, requestedAmount: string, refundId: string, refundAmount: string) =>
    fundingFact("payments.wallet-funding-refunded", fundingId, requestedAmount, {
      refundId,
      refundAmount,
      reservationId: `prr_${fundingId}_${refundId}`,
      processorRefundReference: `re_${refundId}`,
      factId: `payments.wallet-funding-refunded:${fundingId}:${refundId}`,
    });
  const lostDisputeFact = (fundingId: string, requestedAmount: string, disputeId: string) =>
    fundingFact("payments.wallet-funding-dispute-recorded", fundingId, requestedAmount, {
      disputeId,
      lifecycle: "lost",
      disputeAmount: addMoney(requestedAmount, "0.89"),
      disputeFeeAmount: "15.00",
    });
  /** What Payments says of a failed refund in these tests: nothing stands against it, unless set. */
  const refundHold = { answer: null as "contradicted" | "unverified" | null };
  const readRefundHold = async () => refundHold.answer;
  const reaction = () => {
    const kept = createKeptWalletFundingFactStore(pool);
    const handlers = buildSettlementWalletFundingSourceHandlers(wallets(), kept, { refundHold: readRefundHold });
    return { kept, deliver: (event: ReturnType<typeof fundingFact>) => handlers[event.type]!(event) };
  };
  const prepaidEventTypes = async (accountId: AccountId = SELLER) =>
    (await readCompleteStream(createPostgresEventStore({ pool }), { streamId: `settlement.wallet-${accountId}` }))
      .map((event) => event.eventType)
      .filter((type) => type.startsWith("settlement.wallet.prepaid-"));
  const turnedOff = async (work: () => Promise<void>) => {
    vi.stubEnv("SETTLEMENT_PREPAID_BALANCE_ENABLED", "false");
    try {
      await work();
    } finally {
      vi.stubEnv("SETTLEMENT_PREPAID_BALANCE_ENABLED", "true");
    }
  };

  describe("prepaid-balance-refund-failure-credit", () => {
    const refundFailedFact = (fundingId: string, requestedAmount: string, refundId: string, refundAmount: string) =>
      fundingFact("payments.wallet-funding-refund-failed", fundingId, requestedAmount, {
        refundId,
        refundAmount,
        reservationId: `prr_${fundingId}_${refundId}`,
        processorRefundReference: `re_${refundId}`,
        failureReason: "expired_or_canceled_card",
        failureBalanceTransactionReference: `txn_${refundId}`,
        factId: `payments.wallet-funding-refund-failed:${fundingId}:${refundId}`,
      });
    const paid = (refundId: string, amount: string) => ({
      ...refundOf("wfp_1", refundId, amount),
      accountId: SELLER as string,
      reservationId: `prr_wfp_1_${refundId}`,
      processorRefundReference: `re_${refundId}`,
      processorPaymentReference: "pi_wfp_1",
      factId: `payments.wallet-funding-refunded:wfp_1:${refundId}`,
    });
    const failed = (refundId: string, amount: string) => ({
      ...paid(refundId, amount),
      failureReason: "expired_or_canceled_card",
      failureBalanceTransactionReference: `txn_${refundId}`,
      factId: `payments.wallet-funding-refund-failed:wfp_1:${refundId}`,
    });
    const reserveBoth = async () => {
      const authority = createSettlementPrepaidRefundAuthority(pool);
      await authority.reserve({ ...refundOf("wfp_1", "wfr_1", "10.00"), accountId: SELLER as string });
      await authority.reserve({ ...refundOf("wfp_1", "wfr_2", "5.00"), accountId: SELLER as string });
      return authority;
    };

    it("returns a failed refund's money once beside a spend hold and another refund, from the port and the fact together", async () => {
      await fund("wfp_1", "25.00");
      await wallets().placeSpendHold(
        { accountId: SELLER, holdId: "hold_1", paymentId: "pay_hold_1" as PaymentId, amount: "4.00" },
        context,
      );
      const authority = await reserveBoth();
      await authority.commit(paid("wfr_1", "10.00"));
      await authority.commit(paid("wfr_2", "5.00"));
      expect((await wallets().loadWalletState(SELLER)).prepaidBalanceAmount).toBe("10.00");

      const { deliver } = reaction();
      const fact = refundFailedFact("wfp_1", "25.00", "wfr_1", "10.00");
      const answers = await Promise.all([
        authority.credit(failed("wfr_1", "10.00")),
        authority.credit(failed("wfr_1", "10.00")),
        deliver(fact),
        deliver(fact),
      ]);
      expect(answers.slice(0, 2)).toEqual([{ outcome: "credited" }, { outcome: "credited" }]);
      // The refund's own fact and commit, redelivered after the credit, change nothing.
      await deliver(refundedFact("wfp_1", "25.00", "wfr_1", "10.00"));
      expect(await authority.commit(paid("wfr_1", "10.00"))).toEqual({ outcome: "committed" });
      expect(await authority.credit(failed("wfr_1", "10.00"))).toEqual({ outcome: "credited" });

      expect(
        (await prepaidEventTypes()).filter((type) => type === "settlement.wallet.prepaid-refund-failure-credited.v1"),
      ).toHaveLength(1);
      const state = await wallets().loadWalletState(SELLER);
      expect(state.prepaidBalanceAmount).toBe("20.00");
      expect(state.prepaidLots[0]).toMatchObject({ refundedAmount: "5.00", spentAmount: "0.00" });
      expect(state.prepaidRefundReservations.map((reservation) => [reservation.refundId, reservation.status])).toEqual([
        ["wfr_1", "credited"],
        ["wfr_2", "committed"],
      ]);
      expect(state.prepaidRefundExceptions).toEqual([]);
      const detail = await wallets().getPrepaidBalance(SELLER);
      // 25.00 less the 5.00 refund that stood and the 4.00 the spend hold still sets aside.
      expect(detail.lots[0]).toMatchObject({ reservedForRefundAmount: "0.00", refundableAmount: "16.00" });

      await project();
      await project();
      const read = await readModel();
      expect(read.wallet).toEqual({ prepaid: "20.00", available: "0.00", pending: "0.00" });
      expect(read.entries.filter((entry) => entry.kind === "wallet-funding-refund-failure")).toEqual([
        expect.objectContaining({ direction: "credit", amount: "10.00", funds_status: "prepaid" }),
      ]);
      expect(read.entries.filter((entry) => entry.kind === "wallet-funding-refund")).toHaveLength(2);
      expect((await queryLiabilitySnapshot(pool, "usd")).walletLiabilityAmount).toBe("20.00");
      // The card fee was never credited and is not returned.
      expect(state.prepaidLots[0]).toMatchObject({ requestedAmount: "25.00", feeAmount: "0.89" });
    });

    it("credits nothing for a failure that arrives before its commit, then credits once after it", async () => {
      await fund("wfp_1", "25.00");
      const authority = await reserveBoth();
      const { deliver } = reaction();
      // The fact is delivered first and finds the reservation still open.
      await deliver(refundFailedFact("wfp_1", "25.00", "wfr_1", "10.00"));
      await expect(authority.credit(failed("wfr_1", "10.00"))).rejects.toThrow(
        "prepaid_refund_credit_exception:failure-reservation-not-committed",
      );
      let state = await wallets().loadWalletState(SELLER);
      expect(state.prepaidBalanceAmount).toBe("25.00");
      expect(state.prepaidRefundReservations[0]).toMatchObject({ status: "active" });
      expect(state.prepaidRefundExceptions.map((exception) => exception.reason)).toEqual([
        "failure-reservation-not-committed",
      ]);

      await authority.commit(paid("wfr_1", "10.00"));
      expect(await authority.credit(failed("wfr_1", "10.00"))).toEqual({ outcome: "credited" });
      state = await wallets().loadWalletState(SELLER);
      expect(state.prepaidBalanceAmount).toBe("25.00");
      expect(state.prepaidRefundReservations[0]).toMatchObject({ status: "credited" });
    });

    it("never credits a refund that was released, and never releases one that was credited", async () => {
      await fund("wfp_1", "25.00");
      const authority = await reserveBoth();
      const reservation = {
        ...refundOf("wfp_1", "wfr_1", "10.00"),
        accountId: SELLER as string,
        reservationId: "prr_wfp_1_wfr_1",
      };
      const refused = {
        ...reservation,
        evidence: "create-rejected" as const,
        providerRequestId: "req_refused",
        rejectionCode: "charge_disputed",
        absenceEvidenceId: "req_listed",
      };
      expect(await Promise.all([authority.release(refused), authority.release(refused)])).toEqual([
        { outcome: "released" },
        { outcome: "released" },
      ]);
      await expect(authority.credit(failed("wfr_1", "10.00"))).rejects.toThrow(
        "prepaid_refund_credit_exception:failure-reservation-not-committed",
      );
      expect((await wallets().loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");

      await authority.commit(paid("wfr_2", "5.00"));
      await authority.credit(failed("wfr_2", "5.00"));
      await expect(
        authority.release({ ...refused, refundId: "wfr_2", reservationId: "prr_wfp_1_wfr_2", amount: "5.00" }),
      ).rejects.toThrow("A paid refund cannot be released.");
      const state = await wallets().loadWalletState(SELLER);
      expect(state.prepaidBalanceAmount).toBe("25.00");
      expect(state.prepaidRefundReservations.map((reservation) => reservation.status)).toEqual([
        "released",
        "credited",
      ]);
      expect(
        (await prepaidEventTypes()).filter((type) => type === "settlement.wallet.prepaid-refund-released.v1"),
      ).toHaveLength(1);
    });

    it("keeps the failure fact while turned off and returns the money once when turned on", async () => {
      await fund("wfp_1", "25.00");
      const authority = await reserveBoth();
      await authority.commit(paid("wfr_1", "10.00"));
      const { kept, deliver } = reaction();
      await turnedOff(async () => {
        await deliver(refundFailedFact("wfp_1", "25.00", "wfr_1", "10.00"));
        await expect(authority.credit(failed("wfr_1", "10.00"))).rejects.toThrow();
      });
      expect(await kept.count()).toBe(1);
      expect((await wallets().loadWalletState(SELLER)).prepaidBalanceAmount).toBe("15.00");
      const options = { limit: 10, refundHold: readRefundHold };
      expect(await applyKeptWalletFundingFacts(wallets(), kept, options)).toEqual({ applied: 1, held: 0, failed: 0 });
      expect(await applyKeptWalletFundingFacts(wallets(), kept, options)).toMatchObject({ applied: 0 });
      expect((await wallets().loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");
      expect(await kept.count()).toBe(0);
    });

    it("holds a kept failure fact for an operator, apart from its funding, when its refund is contradicted", async () => {
      await fund("wfp_1", "25.00");
      const authority = await reserveBoth();
      await authority.commit(paid("wfr_1", "10.00"));
      const { kept, deliver } = reaction();
      await turnedOff(async () => {
        await deliver(refundFailedFact("wfp_1", "25.00", "wfr_1", "10.00"));
      });
      refundHold.answer = "contradicted";
      try {
        const options = { limit: 10, refundHold: readRefundHold };
        expect(await applyKeptWalletFundingFacts(wallets(), kept, options)).toEqual({ applied: 0, held: 1, failed: 0 });
        expect((await wallets().loadWalletState(SELLER)).prepaidBalanceAmount).toBe("15.00");
        const open = await wallets().listOpenPrepaidItems({ limit: 10, offset: 0 });
        expect(open.held_funding_facts.map((held) => [held.event_type, held.funding_id, held.held_reason])).toEqual([
          ["payments.wallet-funding-refund-failed", "wfp_1", "refund-failure-contradicted"],
        ]);
        // The funding itself is not held: another refund of it is still committed from its fact.
        await deliver(refundedFact("wfp_1", "25.00", "wfr_2", "5.00"));
        const state = await wallets().loadWalletState(SELLER);
        expect(state.prepaidBalanceAmount).toBe("10.00");
        expect(
          state.prepaidRefundReservations.map((reservation) => [reservation.refundId, reservation.status]),
        ).toEqual([
          ["wfr_1", "committed"],
          ["wfr_2", "committed"],
        ]);
        // Without the reader the fact waits: nothing is credited by a host that cannot ask Payments.
        await kept.keep({
          eventId: "evt_unbound",
          eventType: "payments.wallet-funding-refund-failed",
          accountId: SELLER,
          fundingId: "wfp_1",
          data: refundFailedFact("wfp_1", "25.00", "wfr_2", "5.00").data as never,
          context,
        });
        expect(await applyKeptWalletFundingFacts(wallets(), kept, { limit: 10 })).toEqual({
          applied: 0,
          held: 0,
          failed: 1,
        });
        expect((await wallets().loadWalletState(SELLER)).prepaidBalanceAmount).toBe("10.00");
      } finally {
        refundHold.answer = null;
      }
    });
  });

  it("applies kept facts in the order they arrived, so the wallet never shows refunded or disputed money", async () => {
    const { kept, deliver } = reaction();
    // Turned on: a funding is credited and a refund of $10.00 of it is reserved.
    await deliver(capturedFact("wfp_1", "25.00"));
    const authority = createSettlementPrepaidRefundAuthority(pool);
    const reserved = await authority.reserve(refundOf("wfp_1", "wfr_1", "10.00"));
    expect(reserved.outcome).toBe("reserved");
    const before = await prepaidEventTypes();

    await turnedOff(async () => {
      // The card processor pays that refund, a second funding is captured and then lost to a dispute.
      await deliver(refundedFact("wfp_1", "25.00", "wfr_1", "10.00"));
      await deliver(capturedFact("wfp_2", "40.00"));
      await deliver(lostDisputeFact("wfp_2", "40.00", "dp_2"));
      expect(await kept.count()).toBe(3);
      // Payments' own commit of the paid refund is refused too and stays open on its side.
      await expect(
        authority.commit({
          ...refundOf("wfp_1", "wfr_1", "10.00"),
          reservationId: "prr_wfp_1_wfr_1",
          processorRefundReference: "re_wfr_1",
          processorPaymentReference: "pi_wfp_1",
          factId: "payments.wallet-funding-refunded:wfp_1:wfr_1",
        }),
      ).rejects.toThrow("Prepaid Balance is not turned on.");
      // Nothing was written, and the reserved $10.00 is still set aside, so it cannot be spent.
      expect(await prepaidEventTypes()).toEqual(before);
      const waiting = await wallets().getPrepaidBalance(SELLER);
      expect(waiting.prepaidBalanceAmount).toBe("25.00");
      expect(waiting.lots[0]).toMatchObject({ reservedForRefundAmount: "10.00", spendableAmount: "15.00" });
    });

    // Two workers catch up at once after it is turned on.
    const results = await Promise.all([
      applyKeptWalletFundingFacts(wallets(), kept, { limit: 10 }),
      applyKeptWalletFundingFacts(wallets(), kept, { limit: 10 }),
    ]);
    expect(results.map((result) => [result.held, result.failed])).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(await kept.count()).toBe(0);

    // Each fact was decided once, in arrival order: the refund is debited from its lot, the second
    // funding is credited, and only then is its dispute taken back.
    expect(await prepaidEventTypes()).toEqual([
      "settlement.wallet.prepaid-funded.v1",
      "settlement.wallet.prepaid-refund-reserved.v1",
      "settlement.wallet.prepaid-refund-committed.v1",
      "settlement.wallet.prepaid-funded.v1",
      "settlement.wallet.prepaid-dispute-lost-recorded.v1",
      "settlement.wallet.prepaid-clawed-back.v1",
    ]);
    const detail = await wallets().getPrepaidBalance(SELLER);
    // $65.00 added, $10.00 refunded to the card, $40.89 lost to the dispute: $14.11 is left.
    expect(detail.prepaidBalanceAmount).toBe("14.11");
    expect(detail.lots.map((lot) => [lot.fundingId, lot.refundedAmount, lot.clawedBackAmount])).toEqual([
      ["wfp_1", "10.00", "0.89"],
      ["wfp_2", "0.00", "40.00"],
    ]);
    expect(detail.refundExceptions).toEqual([]);
    // The dispute fee is owed from available balance.
    expect((await wallets().loadWalletState(SELLER)).availableBalanceAmount).toBe("-15.00");

    await project();
    await project();
    expect((await readModel()).wallet).toMatchObject({ prepaid: "14.11", available: "-15.00" });
    const open = await listOpenPrepaidItems(pool);
    expect([open.total, open.kept_funding_fact_count, open.held_funding_fact_count]).toEqual([0, 0, 0]);
  });

  it("does not credit a kept funding whose refund was already paid, and shows both facts to an operator", async () => {
    const { kept, deliver } = reaction();
    await turnedOff(async () => {
      await deliver(capturedFact("wfp_9", "25.00"));
      // A paid refund of a funding that was never credited here: nothing reserved it.
      await deliver(refundedFact("wfp_9", "25.00", "wfr_9", "10.00"));
      await deliver(capturedFact("wfp_10", "40.00"));
    });

    const results = await Promise.all([
      applyKeptWalletFundingFacts(wallets(), kept, { limit: 10 }),
      applyKeptWalletFundingFacts(wallets(), kept, { limit: 10 }),
    ]);
    expect(results.map((result) => result.failed)).toEqual([0, 0]);

    // The other funding is credited. The refunded one is not, and no exception was written for it.
    const state = await wallets().loadWalletState(SELLER);
    expect(state.prepaidLots.map((lot) => lot.fundingId)).toEqual(["wfp_10"]);
    expect(state.prepaidBalanceAmount).toBe("40.00");
    expect(await prepaidEventTypes()).toEqual(["settlement.wallet.prepaid-funded.v1"]);

    const open = await listOpenPrepaidItems(pool);
    expect([open.kept_funding_fact_count, open.held_funding_fact_count]).toEqual([2, 2]);
    expect(open.held_funding_facts.map((held) => [held.event_type, held.funding_id, held.held_reason])).toEqual([
      ["payments.wallet-funding-captured", "wfp_9", "refund-without-reservation"],
      ["payments.wallet-funding-refunded", "wfp_9", "refund-without-reservation"],
    ]);

    // A later fact about that funding is held as well, and no later pass applies a held fact.
    await deliver(lostDisputeFact("wfp_9", "25.00", "dp_9"));
    expect(await applyKeptWalletFundingFacts(wallets(), kept, { limit: 10 })).toEqual({
      applied: 0,
      held: 0,
      failed: 0,
    });
    expect((await listOpenPrepaidItems(pool)).held_funding_fact_count).toBe(3);
    const after = await wallets().loadWalletState(SELLER);
    expect([after.prepaidBalanceAmount, after.availableBalanceAmount]).toEqual(["40.00", "0.00"]);
    expect(after.prepaidDisputes).toEqual([]);
  });

  /** The real wallets, except that crediting a funding of an account in `stuck` fails. */
  const walletsFailingFor = (stuck: { accounts: ReadonlySet<string> }) => {
    const real = wallets();
    return {
      prepaidBalanceEnabled: () => real.prepaidBalanceEnabled(),
      creditPrepaidFunding: (async (params, eventContext) => {
        if (stuck.accounts.has(params.accountId)) throw new Error("This funding cannot be credited yet.");
        return real.creditPrepaidFunding(params, eventContext);
      }) as typeof real.creditPrepaidFunding,
      commitPrepaidRefund: real.commitPrepaidRefund,
      creditPrepaidRefundFailure: real.creditPrepaidRefundFailure,
      recordPrepaidDisputeLost: real.recordPrepaidDisputeLost,
      loadWalletState: real.loadWalletState,
    };
  };
  const failingRows = async () =>
    (
      await pool.query<{ account_id: string; attempt_count: number; next_attempt_at: Date | null }>(
        `SELECT account_id, attempt_count, next_attempt_at FROM settlement_wallet_funding_kept_facts
         WHERE held_reason IS NULL ORDER BY kept_sequence ASC`,
      )
    ).rows;

  it("applies account 101 while 100 older accounts keep failing, and goes on trying those", async () => {
    const kept = createKeptWalletFundingFactStore(pool);
    const stuckAccounts = Array.from({ length: 100 }, (_, index) => `acc_stuck_${String(index).padStart(3, "0")}`);
    const stuck = { accounts: new Set<string>(stuckAccounts) };
    const port = walletsFailingFor(stuck);
    const start = Date.parse("2026-12-10T00:00:00.000Z");
    const pass = (minutes: number) =>
      applyKeptWalletFundingFacts(port, kept, { limit: 100, now: () => new Date(start + minutes * 60_000) });
    const fact = (accountId: string, fundingId: string) => {
      const event = fundingFact("payments.wallet-funding-captured", fundingId, "25.00", { accountId });
      return {
        eventId: event.id,
        eventType: "payments.wallet-funding-captured" as const,
        accountId,
        fundingId,
        data: event.data as never,
        context,
      };
    };
    for (const accountId of stuckAccounts) await kept.keep(fact(accountId, `wfp_${accountId}`));
    await kept.keep(fact(SELLER, "wfp_account_101"));

    // The first pass is filled by the 100 older accounts, and every one fails.
    expect(await pass(0)).toEqual({ applied: 0, held: 0, failed: 100 });
    // They now wait, so the next pass reaches the account behind them.
    expect(await pass(0)).toEqual({ applied: 1, held: 0, failed: 0 });
    expect((await wallets().loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");
    expect(await kept.count()).toBe(100);

    // An operator sees how many are failing, how often, and when they are tried again.
    const open = await listOpenPrepaidItems(pool);
    expect([open.kept_funding_fact_count, open.held_funding_fact_count, open.failing_funding_fact_count]).toEqual([
      100, 0, 100,
    ]);
    expect(open.failing_funding_facts).toHaveLength(50);
    expect(open.failing_funding_facts[0]).toMatchObject({
      event_type: "payments.wallet-funding-captured",
      account_id: "acc_stuck_000",
      funding_id: "wfp_acc_stuck_000",
      attempt_count: 1,
    });
    expect(new Date(open.failing_funding_facts[0]!.next_attempt_at).toISOString()).toBe("2026-12-10T00:01:00.000Z");
    expect(await kept.waitsAfterFailure("acc_stuck_000", new Date(start + 30_000).toISOString())).toBe(true);
    expect(await kept.waitsAfterFailure("acc_stuck_000", new Date(start + 60_000).toISOString())).toBe(false);
    expect(await kept.waitsAfterFailure(SELLER, new Date(start).toISOString())).toBe(false);

    // Inside the wait nothing is tried. After it, all are tried again and wait twice as long.
    expect(await pass(0.5)).toEqual({ applied: 0, held: 0, failed: 0 });
    expect(await pass(1)).toEqual({ applied: 0, held: 0, failed: 100 });
    expect(await pass(2.9)).toEqual({ applied: 0, held: 0, failed: 0 });
    expect(await pass(3)).toEqual({ applied: 0, held: 0, failed: 100 });
    const rows = await failingRows();
    expect(new Set(rows.map((row) => row.attempt_count))).toEqual(new Set([3]));
    expect(new Set(rows.map((row) => row.next_attempt_at?.toISOString()))).toEqual(
      new Set(["2026-12-10T00:07:00.000Z"]),
    );

    // The wait never grows past an hour.
    const at = new Date(start + 600 * 60_000).toISOString();
    for (let failure = 0; failure < 6; failure += 1) await kept.recordFailure("acc_stuck_000", at);
    const capped = (await failingRows()).find((row) => row.account_id === "acc_stuck_000")!;
    expect([capped.attempt_count, capped.next_attempt_at?.toISOString()]).toEqual([9, "2026-12-10T11:00:00.000Z"]);

    // Once whatever stopped them is gone, they are applied, however often they failed.
    stuck.accounts = new Set();
    expect(await pass(660)).toEqual({ applied: 100, held: 0, failed: 0 });
    expect(await kept.count()).toBe(0);
    expect((await wallets().loadWalletState("acc_stuck_000" as AccountId)).prepaidBalanceAmount).toBe("25.00");
    expect((await listOpenPrepaidItems(pool)).failing_funding_fact_count).toBe(0);
  });

  it("keeps a fact that arrives for an account whose kept fact fails behind it, and does not fail the arrival", async () => {
    const kept = createKeptWalletFundingFactStore(pool);
    const stuck = { accounts: new Set<string>([SELLER]) };
    const clock = { at: Date.parse("2026-12-10T00:00:00.000Z") };
    const now = () => new Date(clock.at);
    const handlers = buildSettlementWalletFundingSourceHandlers(walletsFailingFor(stuck), kept, { now });
    const deliver = (event: ReturnType<typeof fundingFact>) => handlers[event.type]!(event);
    const keptOrder = async () =>
      (
        await pool.query<{ funding_id: string; attempt_count: number }>(
          `SELECT funding_id, attempt_count FROM settlement_wallet_funding_kept_facts ORDER BY kept_sequence ASC`,
        )
      ).rows.map((row) => [row.funding_id, row.attempt_count]);

    await turnedOff(async () => {
      await deliver(capturedFact("wfp_first", "25.00"));
    });
    // Turned on, a second funding of the same account arrives while the first cannot be credited.
    await expect(deliver(capturedFact("wfp_second", "40.00"))).resolves.toBeUndefined();
    expect(await keptOrder()).toEqual([
      ["wfp_first", 1],
      ["wfp_second", 0],
    ]);
    // While the account waits, a third is kept behind without another attempt.
    await deliver(capturedFact("wfp_third", "5.00"));
    expect(await keptOrder()).toEqual([
      ["wfp_first", 1],
      ["wfp_second", 0],
      ["wfp_third", 0],
    ]);
    expect((await wallets().loadWalletState(SELLER)).prepaidLots).toEqual([]);

    // After the wait the next arrival applies all of them, oldest first, then itself.
    stuck.accounts = new Set();
    clock.at += 60_000;
    await deliver(capturedFact("wfp_fourth", "1.00"));
    expect(await kept.count()).toBe(0);
    const state = await wallets().loadWalletState(SELLER);
    expect(state.prepaidLots.map((lot) => lot.fundingId)).toEqual([
      "wfp_first",
      "wfp_second",
      "wfp_third",
      "wfp_fourth",
    ]);
    expect(state.prepaidBalanceAmount).toBe("71.00");
  });

  it("keeps showing and spending the money a seller holds when it is turned off again", async () => {
    const { kept, deliver } = reaction();
    await deliver(capturedFact("wfp_1", "10.00"));
    await deliver(capturedFact("wfp_2", "20.00"));
    await earn("5.00");
    await project();
    const liability = await queryLiabilitySnapshot(pool, "usd");

    await turnedOff(async () => {
      // The read model and the liability total still carry the added funds.
      expect((await readModel()).wallet).toMatchObject({ prepaid: "30.00", available: "5.00" });
      expect(await queryLiabilitySnapshot(pool, "usd")).toEqual(liability);
      const wallet = await wallets().getWallet(SELLER);
      expect(wallet.prepaid_balance_amount).toBe("30.00");
      expect(await wallets().getSpendableBalanceAmount(wallet)).toBe("35.00");

      // A purchase still spends them first, and the read model follows.
      const held = await wallets().placeSpendHold(
        { accountId: SELLER, holdId: "hold_off", paymentId: "pay_off" as PaymentId, amount: "12.00" },
        context,
      );
      expect(held.heldAmount).toBe("12.00");
      await wallets().postEntry(
        {
          accountId: SELLER,
          ledgerEntryId: "led_spend_off" as never,
          kind: "platform-purchase",
          direction: "debit",
          amount: "12.00",
          currencyCode: "usd",
          fundsStatus: "available",
          postedAt: AT,
          spendHoldId: "hold_off",
        },
        context,
      );
      await wallets().releaseSpendHold({ accountId: SELLER, holdId: "hold_off", reason: "payment-captured" }, context);
      await project();
      expect((await readModel()).wallet).toMatchObject({ prepaid: "18.00", available: "5.00" });

      // A funding captured now is kept, not credited, and nothing prepaid is written for it.
      await deliver(capturedFact("wfp_3", "7.00"));
      expect(await kept.count()).toBe(1);
      expect(await prepaidEventTypes()).toEqual([
        "settlement.wallet.prepaid-funded.v1",
        "settlement.wallet.prepaid-funded.v1",
      ]);
    });

    // Turned on again, the kept funding is credited once on top of what was left.
    expect(await applyKeptWalletFundingFacts(wallets(), kept, { limit: 10 })).toEqual({
      applied: 1,
      held: 0,
      failed: 0,
    });
    await project();
    await project();
    expect((await readModel()).wallet).toMatchObject({ prepaid: "25.00", available: "5.00" });
  });
});
