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
      expect(await applyKeptWalletFundingFacts(wallets(), kept, { limit: 10 })).toEqual({ applied: 0, failed: 0 });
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
});
