import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { AccountId, LedgerEntryId, PaymentId } from "@chase-sets/primitives/typed-ids";
import { module as settlementModule } from "../../../../index";
import { createSettlementCheckoutBalanceCreditResolver } from "../../api/balance-credit-hold-port";
import { balanceCreditHoldId } from "../../domain/domain";
import { buildWalletProjectionHandlers } from "../../read-model/projection";
import { listBalanceCreditShortfalls, listExpiredActiveSpendHolds } from "../../read-model/queries";
import { buildSettlementPaymentInputProjectionHandlers } from "./payment-source-projection";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["settlement"] as const;
const buyer = "acc_synthetic_hold_buyer" as AccountId;
const context: EventStoreContext = {
  tenantId: "tnt_synthetic" as never,
  audit: { performedByUserId: "usr_synthetic" as never, forAccountId: buyer },
};
const HOLD_LIMIT_MS = 72 * 60 * 60_000;

describeDb("wallet balance held for a payment", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>> | undefined;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "balance_hold_lifetime");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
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

  function harness() {
    const { wallets } = settlementModule.createServices(pool, {});
    const resolver = createSettlementCheckoutBalanceCreditResolver(pool, undefined, undefined);
    const payments = buildSettlementPaymentInputProjectionHandlers(pool, wallets);
    const walletPages = buildWalletProjectionHandlers(pool);
    const eventStore = createPostgresEventStore({ pool });
    let projected = 0;
    /** Brings the wallet read model up to the wallet's stream and returns that stream. */
    async function projectWallet() {
      const history = await eventStore.readStream({ streamId: `settlement.wallet-${buyer}` });
      for (const event of history.slice(projected)) await walletPages[event.eventType]?.(toTransportEvent(event));
      projected = history.length;
      return history;
    }
    const versions = new Map<string, number>();
    function fact(type: string, paymentId: string, data: Record<string, unknown>) {
      const streamVersion = (versions.get(paymentId) ?? 0) + 1;
      versions.set(paymentId, streamVersion);
      return buildTransportEvent(
        type,
        { paymentId, ...data },
        {
          id: `evt_${paymentId}_${streamVersion}`,
          streamId: `payments.payment-${paymentId}`,
          streamVersion,
          globalPosition: String(streamVersion),
          tenantId: context.tenantId,
          audit: context.audit,
          trace: {},
          timing: { occurredAt: "2026-05-01T00:00:00.000Z", recordedAt: "2026-05-01T00:00:00.000Z" },
        },
      );
    }
    const created = (paymentId: string, balanceCreditAmount: string) =>
      fact("payments.payment-created", paymentId, {
        buyerAccountId: buyer,
        orderIds: [],
        sellerPayouts: [],
        amount: balanceCreditAmount,
        balanceCreditAmount,
        processorAmount: "0.00",
        marketplaceSalesFeeAmount: "0.00",
        currencyCode: "usd",
        processorName: "stripe",
        processorPaymentReference: `pi_${paymentId}`,
        processorStatus: "processing",
        createdAt: "2026-05-01T00:00:00.000Z",
      });
    const captured = (paymentId: string, balanceCreditAmount: string, capturedAt: string) =>
      fact("payments.payment-captured", paymentId, {
        buyerAccountId: buyer,
        balanceCreditAmount,
        currencyCode: "usd",
        processorStatus: "succeeded",
        capturedAt,
        sellerPayouts: [],
      });
    const failed = (paymentId: string, balanceCreditAmount: string, failedAt: string) =>
      fact("payments.payment-failed", paymentId, {
        buyerAccountId: buyer,
        balanceCreditAmount,
        processorStatus: "failed",
        failureCode: "payment_failed",
        failureMessage: "The bank returned the payment.",
        failedAt,
      });
    async function fund(amount: string, ledgerEntryId = "led_synthetic_hold_funds") {
      await wallets.postEntry(
        {
          accountId: buyer,
          ledgerEntryId: ledgerEntryId as LedgerEntryId,
          kind: "adjustment",
          direction: "credit",
          amount,
        },
        context,
      );
    }
    /** Holds `amount` for the payment and starts its time limit, as a payment waiting for confirmation does. */
    async function hold(paymentId: string, amount: string) {
      const placement = { buyerAccountId: buyer, paymentId: paymentId as PaymentId };
      await resolver.placeSpendHold(
        { ...placement, currencyCode: "usd", requestedAmount: amount, expiresAt: null },
        context,
      );
      await resolver.setSpendHoldExpiry(placement, context);
      const state = await wallets.loadWalletState(buyer);
      const placed = state.spendHolds.find((item) => item.holdId === balanceCreditHoldId(paymentId))!;
      expect(Date.parse(placed.expiresAt!) - Date.parse(placed.placedAt)).toBe(HOLD_LIMIT_MS);
      return new Date(Date.parse(placed.expiresAt!) + 8 * 60 * 60_000).toISOString();
    }
    const expiredHoldIds = async (now: string) =>
      (await listExpiredActiveSpendHolds(pool, { now })).map((item) => item.hold_id);
    return { wallets, payments, projectWallet, created, captured, failed, fund, hold, expiredHoldIds };
  }

  it("keeps the hold of a payment still waiting for confirmation past the time limit, and captures from it", async () => {
    const { wallets, payments, projectWallet, created, captured, fund, hold, expiredHoldIds } = harness();
    await fund("50.00");
    const afterLimit = await hold("pay_synthetic_slow", "20.00");
    await payments["payments.payment-created"]!(created("pay_synthetic_slow", "20.00"));
    await projectWallet();

    expect(await expiredHoldIds(afterLimit)).toEqual([]);
    await expect(wallets.sweepExpiredSpendHolds({ now: afterLimit }, context)).resolves.toEqual({
      released: 0,
      skipped: 0,
    });
    expect((await wallets.loadWalletState(buyer)).heldBalanceAmount).toBe("20.00");

    await payments["payments.payment-captured"]!(captured("pay_synthetic_slow", "20.00", afterLimit));
    const history = await projectWallet();

    const state = await wallets.loadWalletState(buyer);
    expect(state.availableBalanceAmount).toBe("30.00");
    expect(state.heldBalanceAmount).toBe("0.00");
    expect(state.negativeBalanceStatus).toBe("in-good-standing");
    expect(
      history
        .filter((event) => event.eventType === "settlement.wallet.spend-hold-released")
        .map((event) => (event.payload as { reason: string }).reason),
    ).toEqual(["payment-captured"]);
    expect(await listBalanceCreditShortfalls(pool)).toEqual([]);
  });

  it("ends a waiting payment's hold once when the payment fails", async () => {
    const { wallets, payments, projectWallet, created, failed, fund, hold, expiredHoldIds } = harness();
    await fund("50.00");
    const afterLimit = await hold("pay_synthetic_returned", "20.00");
    await payments["payments.payment-created"]!(created("pay_synthetic_returned", "20.00"));
    await projectWallet();
    expect(await expiredHoldIds(afterLimit)).toEqual([]);

    const fact = failed("pay_synthetic_returned", "20.00", afterLimit);
    await payments["payments.payment-failed"]!(fact);
    await payments["payments.payment-failed"]!(fact);
    const history = await projectWallet();

    expect(
      history
        .filter((event) => event.eventType === "settlement.wallet.spend-hold-released")
        .map((event) => (event.payload as { reason: string }).reason),
    ).toEqual(["payment-failed"]);
    const state = await wallets.loadWalletState(buyer);
    expect(state.heldBalanceAmount).toBe("0.00");
    expect(state.availableBalanceAmount).toBe("50.00");
    await expect(wallets.sweepExpiredSpendHolds({ now: afterLimit }, context)).resolves.toEqual({
      released: 0,
      skipped: 0,
    });
  });

  it("keeps the time limit for a hold with no payment on record and for one whose payment has ended", async () => {
    const { wallets, projectWallet, created, failed, fund, hold, expiredHoldIds } = harness();
    await fund("50.00");
    await hold("pay_synthetic_never_started", "10.00");
    await hold("pay_synthetic_ended", "10.00");
    const afterLimit = await hold("pay_synthetic_waiting", "10.00");
    // Record the payments' facts without the wallet, so the ended payment's hold is still there.
    const recordOnly = buildSettlementPaymentInputProjectionHandlers(pool);
    await recordOnly["payments.payment-created"]!(created("pay_synthetic_ended", "10.00"));
    await recordOnly["payments.payment-failed"]!(failed("pay_synthetic_ended", "10.00", afterLimit));
    await recordOnly["payments.payment-created"]!(created("pay_synthetic_waiting", "10.00"));
    await projectWallet();

    expect(await expiredHoldIds(afterLimit)).toEqual([
      balanceCreditHoldId("pay_synthetic_never_started"),
      balanceCreditHoldId("pay_synthetic_ended"),
    ]);
    await expect(wallets.sweepExpiredSpendHolds({ now: afterLimit }, context)).resolves.toEqual({
      released: 2,
      skipped: 0,
    });
    expect((await wallets.loadWalletState(buyer)).heldBalanceAmount).toBe("10.00");
  });

  it("ends the hold of a payment nothing closed 14 days past the time limit", async () => {
    const { wallets, payments, projectWallet, created, fund, hold, expiredHoldIds } = harness();
    await fund("50.00");
    // Eight hours past the limit, so 13 more days are inside the extra time and 14 more are past it.
    const afterLimit = Date.parse(await hold("pay_synthetic_left_open", "20.00"));
    await payments["payments.payment-created"]!(created("pay_synthetic_left_open", "20.00"));
    await projectWallet();
    const daysLater = (days: number) => new Date(afterLimit + days * 24 * 60 * 60_000).toISOString();

    expect(await expiredHoldIds(daysLater(13))).toEqual([]);
    expect(await expiredHoldIds(daysLater(14))).toEqual([balanceCreditHoldId("pay_synthetic_left_open")]);
    await expect(wallets.sweepExpiredSpendHolds({ now: daysLater(14) }, context)).resolves.toEqual({
      released: 1,
      skipped: 0,
    });
    expect((await wallets.loadWalletState(buyer)).heldBalanceAmount).toBe("0.00");
  });

  it("lists a captured payment whose applied balance was gone, until the wallet is back at zero", async () => {
    const { wallets, payments, projectWallet, created, captured, fund, hold } = harness();
    await fund("50.00");
    // A hold that lapsed with no payment on record, as one placed before this rule could.
    const afterLimit = await hold("pay_synthetic_late", "50.00");
    await projectWallet();
    await expect(wallets.sweepExpiredSpendHolds({ now: afterLimit }, context)).resolves.toEqual({
      released: 1,
      skipped: 0,
    });
    await wallets.postEntry(
      {
        accountId: buyer,
        ledgerEntryId: "led_synthetic_spent_elsewhere" as LedgerEntryId,
        kind: "platform-purchase",
        direction: "debit",
        amount: "50.00",
        postedAt: afterLimit,
      },
      context,
    );
    await payments["payments.payment-created"]!(created("pay_synthetic_late", "50.00"));
    await payments["payments.payment-captured"]!(captured("pay_synthetic_late", "50.00", afterLimit));
    await projectWallet();

    expect(await listBalanceCreditShortfalls(pool)).toEqual([
      expect.objectContaining({
        payment_id: "pay_synthetic_late",
        account_id: buyer,
        applied_amount: "50.00",
        available_balance_amount: "-50.00",
        hold_release_reason: "expired",
      }),
    ]);

    await fund("50.00", "led_synthetic_hold_repaid");
    await projectWallet();
    expect(await listBalanceCreditShortfalls(pool)).toEqual([]);
  });
});
