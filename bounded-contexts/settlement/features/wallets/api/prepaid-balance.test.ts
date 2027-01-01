import { describe, expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import type { AccountId, PaymentId } from "@chase-sets/primitives/typed-ids";
import { addMoney } from "../../../support/runtime-support/common";
import { walletSpendableBalanceAmount } from "../domain/domain";
import { noPrepaidSpendWait } from "../tests/prepaid-spend-wait.test-data";
import { isPrepaidBalanceEnabled } from "./prepaid-balance-setting";
import { createWalletRuntime, type WalletServices } from "./runtime";

function createCheckpointStore(): ProjectionCheckpointStore {
  const checkpoints = new Map<string, ReturnType<typeof String>>();
  return {
    loadCheckpoint: async (name) => (checkpoints.get(name) as never) ?? ZERO_GLOBAL_POSITION,
    saveCheckpoint: async (name, checkpoint) => {
      checkpoints.set(name, checkpoint as never);
    },
  };
}

const SELLER = "acc_seller" as AccountId;
const AT = "2026-12-01T00:00:00.000Z";
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: SELLER as never },
};

/** A wallet runtime over the in-memory event store, whose append is the same compare-and-set gate. */
function createWallets(prepaidBalanceEnabled: () => boolean = () => true) {
  const { eventStore } = createInMemoryEventStore();
  return createWalletRuntime({
    eventStore,
    checkpointStore: createCheckpointStore(),
    db: { query: async () => ({ rows: [] }) } as never,
    prepaidBalanceEnabled,
    prepaidSpendWait: noPrepaidSpendWait,
  });
}

const fund = (wallets: WalletServices, fundingId: string, requestedAmount: string, capturedAt = AT) =>
  wallets.creditPrepaidFunding(
    {
      accountId: SELLER,
      fundingId,
      requestedAmount,
      feeAmount: "0.89",
      grossAmount: addMoney(requestedAmount, "0.89"),
      currencyCode: "usd",
      capturedAt,
    },
    context,
  );

const earn = (wallets: WalletServices, amount: string) =>
  wallets.postEntry(
    {
      accountId: SELLER,
      ledgerEntryId: `led_earned_${amount}` as never,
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

const hold = (wallets: WalletServices, holdId: string, amount: string) =>
  wallets.placeSpendHold({ accountId: SELLER, holdId, paymentId: `pay_${holdId}` as PaymentId, amount }, context);

describe("Prepaid Balance in the wallet runtime", () => {
  it("credits a captured funding once, however often it is delivered", async () => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "25.00");
    await fund(wallets, "wfp_1", "25.00");
    await Promise.allSettled([fund(wallets, "wfp_1", "25.00"), fund(wallets, "wfp_1", "25.00")]);

    const state = await wallets.loadWalletState(SELLER);
    expect(state.prepaidBalanceAmount).toBe("25.00");
    expect(state.availableBalanceAmount).toBe("0.00");
    expect(state.pendingBalanceAmount).toBe("0.00");
    expect(state.prepaidLots).toHaveLength(1);

    const detail = await wallets.getPrepaidBalance(SELLER);
    expect(detail).toMatchObject({
      accountId: SELLER,
      currencyCode: "usd",
      prepaidBalanceAmount: "25.00",
      refundReservations: [],
      disputes: [],
      refundExceptions: [],
    });
    expect(detail.lots).toEqual([
      {
        fundingId: "wfp_1",
        capturedAt: AT,
        requestedAmount: "25.00",
        feeAmount: "0.89",
        grossAmount: "25.89",
        spentAmount: "0.00",
        refundedAmount: "0.00",
        clawedBackAmount: "0.00",
        remainingAmount: "25.00",
        heldAmount: "0.00",
        reservedForRefundAmount: "0.00",
        spendableAmount: "25.00",
        refundableAmount: "25.00",
      },
    ]);
  });

  it("reads an account that never added funds as an empty Prepaid Balance", async () => {
    const wallets = createWallets();
    expect(await wallets.getPrepaidBalance(SELLER)).toEqual({
      accountId: SELLER,
      currencyCode: null,
      prepaidBalanceAmount: "0.00",
      lots: [],
      refundReservations: [],
      disputes: [],
      refundExceptions: [],
    });
  });

  it("spends added funds before available balance and never pays them out", async () => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "10.00");
    await earn(wallets, "5.00");

    expect((await hold(wallets, "hold_1", "12.00")).heldAmount).toBe("12.00");
    const held = await wallets.loadWalletState(SELLER);
    expect(held.spendHolds[0]).toMatchObject({ prepaidPortions: [{ fundingId: "wfp_1", amount: "10.00" }] });
    // Only the available part of the hold lowers what can be paid out.
    expect(held.heldBalanceAmount).toBe("2.00");

    await wallets.postEntry(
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
    await wallets.releaseSpendHold({ accountId: SELLER, holdId: "hold_1", reason: "payment-captured" }, context);

    const spent = await wallets.loadWalletState(SELLER);
    expect(spent.prepaidBalanceAmount).toBe("0.00");
    expect(spent.availableBalanceAmount).toBe("3.00");
    expect(spent.heldBalanceAmount).toBe("0.00");

    // A payout debit is not a wallet spend: with $20 of added funds it can still take only the $3 earned.
    await fund(wallets, "wfp_2", "20.00");
    const payout = (ledgerEntryId: string, amount: string) =>
      wallets.postEntry(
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
    await expect(payout("led_payout_over", "3.01")).rejects.toThrow("Available balance is too low");
    await payout("led_payout", "3.00");
    const paid = await wallets.loadWalletState(SELLER);
    expect(paid.availableBalanceAmount).toBe("0.00");
    expect(paid.prepaidBalanceAmount).toBe("20.00");
  });

  it.each([
    ["the hold is asked for first", true],
    ["the refund is asked for first", false],
  ])("never gives a spend hold and a refund the same money when they race (%s)", async (_name, holdFirst) => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "20.00");

    const placeHold = () => hold(wallets, "hold_1", "20.00");
    const reserve = () => wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "20.00"), context);
    const [first, second] = await Promise.all(holdFirst ? [placeHold(), reserve()] : [reserve(), placeHold()]);
    const placed = (holdFirst ? first : second) as Awaited<ReturnType<typeof placeHold>>;
    const reserved = (holdFirst ? second : first) as Awaited<ReturnType<typeof reserve>>;

    // Exactly one of them got the $20. The other was capped to nothing or refused.
    if (reserved.outcome === "reserved") {
      expect(placed.heldAmount).toBe("0.00");
    } else {
      expect(reserved).toEqual({ outcome: "refused", reason: "insufficient-unspent" });
      expect(placed.heldAmount).toBe("20.00");
    }
    const detail = await wallets.getPrepaidBalance(SELLER);
    expect(addMoney(detail.lots[0]!.heldAmount, detail.lots[0]!.reservedForRefundAmount)).toBe("20.00");
    expect(detail.lots[0]!.spendableAmount).toBe("0.00");
    expect(walletSpendableBalanceAmount(await wallets.loadWalletState(SELLER))).toBe("0.00");
  });

  it("never gives two racing refunds the same money", async () => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "20.00");

    const results = await Promise.all([
      wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "15.00"), context),
      wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_2", "15.00"), context),
    ]);
    expect(results.filter((result) => result.outcome === "reserved")).toHaveLength(1);
    expect(results.filter((result) => result.outcome === "refused")).toEqual([
      { outcome: "refused", reason: "insufficient-unspent" },
    ]);
    const detail = await wallets.getPrepaidBalance(SELLER);
    expect(detail.lots[0]).toMatchObject({ reservedForRefundAmount: "15.00", refundableAmount: "5.00" });
  });

  it("answers a repeated reservation with the first one and refuses a changed one", async () => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "20.00");

    const first = await wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "6.00"), context);
    const again = await wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "6.00"), context);
    const raced = await Promise.all([
      wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "6.00"), context),
      wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "6.00"), context),
    ]);
    expect(first).toEqual({ outcome: "reserved", reservationId: "prr_wfp_1_wfr_1" });
    expect([again, ...raced]).toEqual([first, first, first]);
    expect(await wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "7.00"), context)).toEqual({
      outcome: "refused",
      reason: "identity-conflict",
    });
    expect((await wallets.getPrepaidBalance(SELLER)).refundReservations).toHaveLength(1);
    // Reserving moves no money.
    expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("20.00");
  });

  it("refuses a refund for an account with no wallet, and does not open one", async () => {
    const wallets = createWallets();
    expect(await wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "6.00"), context)).toEqual({
      outcome: "refused",
      reason: "unavailable",
    });
    expect((await wallets.loadWalletState(SELLER)).accountId).toBeNull();
  });

  it("refuses a refund from another lot, from available balance or in another currency", async () => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "5.00");
    await fund(wallets, "wfp_2", "20.00");
    await earn(wallets, "50.00");

    expect(await wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "5.01"), context)).toEqual({
      outcome: "refused",
      reason: "insufficient-unspent",
    });
    expect(await wallets.reservePrepaidRefund(refundOf("wfp_unknown", "wfr_2", "1.00"), context)).toMatchObject({
      outcome: "refused",
    });
    expect(
      await wallets.reservePrepaidRefund(
        { ...refundOf("wfp_1", "wfr_3", "1.00"), currencyCode: "eur" as never },
        context,
      ),
    ).toEqual({ outcome: "refused", reason: "unavailable" });
    expect((await wallets.getPrepaidBalance(SELLER)).refundReservations).toEqual([]);
  });

  it("debits a paid refund once, whoever reports it and however often", async () => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "25.00");
    const reserved = await wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "10.00"), context);
    if (reserved.outcome !== "reserved") throw new Error("expected a reservation");
    const paid = (factId: string) =>
      wallets.commitPrepaidRefund(
        { ...refundOf("wfp_1", "wfr_1", "10.00"), reservationId: reserved.reservationId, factId },
        context,
      );

    expect(await paid("fact_authority")).toEqual({ outcome: "committed" });
    expect(await paid("fact_authority")).toEqual({ outcome: "committed" });
    expect(await Promise.all([paid("fact_integration"), paid("fact_integration")])).toEqual([
      { outcome: "committed" },
      { outcome: "committed" },
    ]);

    const state = await wallets.loadWalletState(SELLER);
    expect(state.prepaidBalanceAmount).toBe("15.00");
    expect(state.availableBalanceAmount).toBe("0.00");
    const detail = await wallets.getPrepaidBalance(SELLER);
    expect(detail.lots[0]).toMatchObject({ refundedAmount: "10.00", remainingAmount: "15.00" });
    expect(detail.refundReservations).toEqual([expect.objectContaining({ status: "committed", amount: "10.00" })]);
    expect(detail.refundExceptions).toEqual([]);

    // A paid refund is never undone by a later "it failed".
    await expect(
      wallets.releasePrepaidRefund(
        {
          ...refundOf("wfp_1", "wfr_1", "10.00"),
          reservationId: reserved.reservationId,
          processorStatus: "failed",
          evidenceId: "evt_late",
        },
        context,
      ),
    ).rejects.toThrow();
    expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("15.00");
  });

  it("records a paid refund that matches no reservation and debits nothing for it", async () => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "25.00");
    const stray = { ...refundOf("wfp_1", "wfr_9", "10.00"), reservationId: "prr_wfp_1_wfr_9", factId: "fact_9" };

    expect(await wallets.commitPrepaidRefund(stray, context)).toEqual({
      outcome: "exception",
      reason: "reservation-missing",
    });
    expect(await wallets.commitPrepaidRefund(stray, context)).toEqual({
      outcome: "exception",
      reason: "reservation-missing",
    });
    const detail = await wallets.getPrepaidBalance(SELLER);
    expect(detail.prepaidBalanceAmount).toBe("25.00");
    expect(detail.refundExceptions).toEqual([
      expect.objectContaining({ refundId: "wfr_9", factId: "fact_9", reason: "reservation-missing", amount: "10.00" }),
    ]);
  });

  it("keeps a paid refund for an account with no wallet as an exception instead of dropping it", async () => {
    const wallets = createWallets();
    expect(
      await wallets.commitPrepaidRefund(
        { ...refundOf("wfp_1", "wfr_1", "10.00"), reservationId: "prr_wfp_1_wfr_1", factId: "fact_1" },
        context,
      ),
    ).toEqual({ outcome: "exception", reason: "reservation-missing" });
    const detail = await wallets.getPrepaidBalance(SELLER);
    expect(detail.prepaidBalanceAmount).toBe("0.00");
    expect(detail.refundExceptions).toHaveLength(1);
  });

  it("frees a refund that did not happen, and then treats a late payment of it as an exception", async () => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "25.00");
    const reserved = await wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "10.00"), context);
    if (reserved.outcome !== "reserved") throw new Error("expected a reservation");
    const failed = () =>
      wallets.releasePrepaidRefund(
        {
          ...refundOf("wfp_1", "wfr_1", "10.00"),
          reservationId: reserved.reservationId,
          processorStatus: "failed",
          evidenceId: "evt_failed",
        },
        context,
      );

    expect((await wallets.getPrepaidBalance(SELLER)).lots[0]).toMatchObject({ spendableAmount: "15.00" });
    await failed();
    await failed();
    expect((await wallets.getPrepaidBalance(SELLER)).lots[0]).toMatchObject({
      spendableAmount: "25.00",
      reservedForRefundAmount: "0.00",
    });

    expect(
      await wallets.commitPrepaidRefund(
        { ...refundOf("wfp_1", "wfr_1", "10.00"), reservationId: reserved.reservationId, factId: "fact_late" },
        context,
      ),
    ).toEqual({ outcome: "exception", reason: "reservation-released" });
    expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");
    // The same refund can never be reserved again.
    expect(await wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "10.00"), context)).toEqual({
      outcome: "refused",
      reason: "identity-conflict",
    });
  });

  it("takes a lost dispute and its fee back once", async () => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "25.00");
    await earn(wallets, "4.00");
    const lost = () =>
      wallets.recordPrepaidDisputeLost(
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

    await lost();
    await lost();
    await Promise.allSettled([lost(), lost()]);

    const state = await wallets.loadWalletState(SELLER);
    expect(state.prepaidBalanceAmount).toBe("0.00");
    // $4.00 earned, less the $0.89 the lot could not cover, less the $15.00 dispute fee.
    expect(state.availableBalanceAmount).toBe("-11.89");
    expect(state.negativeBalanceStatus).toBe("negative");
    const detail = await wallets.getPrepaidBalance(SELLER);
    expect(detail.disputes).toEqual([expect.objectContaining({ disputeId: "dp_1", status: "applied" })]);
    expect(detail.lots[0]).toMatchObject({ clawedBackAmount: "25.00", refundableAmount: "0.00" });
    expect(await wallets.reservePrepaidRefund(refundOf("wfp_1", "wfr_1", "1.00"), context)).toMatchObject({
      outcome: "refused",
    });
  });

  it("limits what refunds of every lot can take together by what the account owes", async () => {
    const wallets = createWallets();
    for (const fundingId of ["wfp_1", "wfp_2", "wfp_3"]) await fund(wallets, fundingId, "10.00");
    await wallets.recordPrepaidDisputeLost(
      {
        accountId: SELLER,
        disputeId: "dp_1",
        fundingId: "wfp_3",
        disputeAmount: "4.00",
        disputeFeeAmount: "15.00",
        currencyCode: "usd",
        recordedAt: AT,
      },
      context,
    );
    // 26.00 is left in the lots and 15.00 is owed, so either lot fits alone and both do not.
    const owing = await wallets.getPrepaidFundingLots(SELLER);
    expect(owing.detail.lots.map((lot) => lot.refundableAmount)).toEqual(["10.00", "10.00", "0.00"]);
    expect(owing.refundableTotalAmount).toBe("11.00");
    // With nothing owed the total is the lots' own amounts, without the disputed lot's 6.00.
    await earn(wallets, "15.00");
    expect((await wallets.getPrepaidFundingLots(SELLER)).refundableTotalAmount).toBe("20.00");
  });

  it("keeps the money of a purchase held before a lost dispute, then takes the rest", async () => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "25.00");
    await hold(wallets, "hold_1", "10.00");
    await wallets.recordPrepaidDisputeLost(
      {
        accountId: SELLER,
        disputeId: "dp_1",
        fundingId: "wfp_1",
        disputeAmount: "25.00",
        disputeFeeAmount: "0.00",
        currencyCode: "usd",
        recordedAt: AT,
      },
      context,
    );

    // Nothing new can use the lot while the dispute waits on the earlier hold.
    const waiting = await wallets.getPrepaidBalance(SELLER);
    expect(waiting.disputes[0]).toMatchObject({ status: "pending" });
    expect(waiting.lots[0]).toMatchObject({ heldAmount: "10.00", spendableAmount: "0.00", refundableAmount: "0.00" });
    expect((await hold(wallets, "hold_2", "5.00")).heldAmount).toBe("0.00");

    await wallets.releaseSpendHold({ accountId: SELLER, holdId: "hold_1", reason: "payment-cancelled" }, context);
    const settled = await wallets.getPrepaidBalance(SELLER);
    expect(settled.disputes[0]).toMatchObject({ status: "applied" });
    expect(settled.prepaidBalanceAmount).toBe("0.00");
    expect((await wallets.loadWalletState(SELLER)).availableBalanceAmount).toBe("0.00");
  });

  it("pays a label from added funds first and returns a refunded label to the same funds", async () => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "10.00");
    await earn(wallets, "5.00");
    const label = {
      accountId: SELLER,
      kind: "platform-purchase" as const,
      amount: "12.00",
      currencyCode: "usd" as const,
      fundsStatus: "available" as const,
      postedAt: AT,
    };
    await wallets.postEntry(
      {
        ...label,
        ledgerEntryId: "led_label" as never,
        direction: "debit",
        allowNegativeBalance: true,
        spendFromPrepaid: true,
      },
      context,
    );
    const spent = await wallets.loadWalletState(SELLER);
    expect(spent.prepaidBalanceAmount).toBe("0.00");
    expect(spent.availableBalanceAmount).toBe("3.00");

    await wallets.postEntry(
      {
        ...label,
        ledgerEntryId: "led_label_refund" as never,
        direction: "credit",
        refundOfLedgerEntryId: "led_label" as never,
      },
      context,
    );
    const refunded = await wallets.loadWalletState(SELLER);
    expect(refunded.prepaidBalanceAmount).toBe("10.00");
    expect(refunded.availableBalanceAmount).toBe("5.00");
  });

  it("leaves added funds alone for a debit that is not a wallet spend", async () => {
    const wallets = createWallets();
    await fund(wallets, "wfp_1", "10.00");
    await earn(wallets, "5.00");
    await wallets.postEntry(
      {
        accountId: SELLER,
        ledgerEntryId: "led_fee" as never,
        kind: "platform-purchase",
        direction: "debit",
        amount: "4.00",
        currencyCode: "usd",
        fundsStatus: "available",
        postedAt: AT,
      },
      context,
    );
    const state = await wallets.loadWalletState(SELLER);
    expect(state.prepaidBalanceAmount).toBe("10.00");
    expect(state.availableBalanceAmount).toBe("1.00");
  });

  it("answers what a purchase can use: available balance alone until funds are added", async () => {
    const wallets = createWallets();
    // No added funds: the read model's available balance is the answer, even when money is owed.
    expect(
      await wallets.getWalletSpendable({
        account_id: SELLER,
        available_balance_amount: "-4.00",
        prepaid_balance_amount: "0.00",
      } as never),
    ).toEqual({ spendableAmount: "-4.00", waiting: null });

    await fund(wallets, "wfp_1", "10.00");
    await earn(wallets, "5.00");
    await hold(wallets, "hold_1", "12.00");
    // With added funds the wallet stream answers: 15.00 less the 12.00 a checkout holds.
    expect(
      await wallets.getWalletSpendable({
        account_id: SELLER,
        available_balance_amount: "5.00",
        prepaid_balance_amount: "10.00",
      } as never),
    ).toEqual({ spendableAmount: "3.00", waiting: [] });
  });

  it("writes nothing to a wallet stream while Prepaid Balance is turned off", async () => {
    const setting = { enabled: false };
    const wallets = createWallets(() => setting.enabled);
    await expect(fund(wallets, "wfp_1", "25.00")).rejects.toThrow("Prepaid Balance is not turned on.");
    expect(
      await wallets.reservePrepaidRefund(
        { accountId: SELLER, fundingId: "wfp_1", refundId: "wfr_1", amount: "5.00", currencyCode: "usd" },
        context,
      ),
    ).toEqual({ outcome: "refused", reason: "unavailable" });
    const refund = {
      accountId: SELLER,
      reservationId: "prr_wfp_1_wfr_1",
      fundingId: "wfp_1",
      refundId: "wfr_1",
      amount: "5.00",
    };
    await expect(
      wallets.commitPrepaidRefund({ ...refund, currencyCode: "usd", factId: "fact_1" }, context),
    ).rejects.toThrow("Prepaid Balance is not turned on.");
    await expect(
      wallets.releasePrepaidRefund({ ...refund, processorStatus: "failed", evidenceId: "evt_1" }, context),
    ).rejects.toThrow("Prepaid Balance is not turned on.");
    await expect(
      wallets.recordPrepaidDisputeLost(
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
      ),
    ).rejects.toThrow("Prepaid Balance is not turned on.");
    // No wallet was opened for any of it.
    expect((await wallets.loadWalletState(SELLER)).accountId).toBeNull();

    setting.enabled = true;
    await fund(wallets, "wfp_1", "25.00");
    expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");
  });

  describe("when it is turned off again after being on", () => {
    function compose() {
      const { eventStore } = createInMemoryEventStore();
      const setting = { enabled: true };
      const wallets = createWalletRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: { query: async () => ({ rows: [] }) } as never,
        prepaidBalanceEnabled: () => setting.enabled,
        prepaidSpendWait: noPrepaidSpendWait,
      });
      const prepaidEvents = async () =>
        (await eventStore.readStream({ streamId: `settlement.wallet-${SELLER}` }))
          .map((event) => event.eventType)
          .filter((type) => type.startsWith("settlement.wallet.prepaid-"));
      return { wallets, setting, prepaidEvents };
    }
    const spend = (wallets: WalletServices, ledgerEntryId: string, amount: string, spendHoldId: string) =>
      wallets.postEntry(
        {
          accountId: SELLER,
          ledgerEntryId: ledgerEntryId as never,
          kind: "platform-purchase",
          direction: "debit",
          amount,
          currencyCode: "usd",
          fundsStatus: "available",
          postedAt: AT,
          spendHoldId,
        },
        context,
      );

    it("keeps the money a seller already holds visible and spendable, and writes no new prepaid work", async () => {
      const { wallets, setting, prepaidEvents } = compose();
      await fund(wallets, "wfp_1", "10.00");
      await fund(wallets, "wfp_2", "20.00");
      await earn(wallets, "5.00");
      expect(await wallets.reservePrepaidRefund(refundOf("wfp_2", "wfr_1", "4.00"), context)).toMatchObject({
        outcome: "reserved",
      });
      const before = await prepaidEvents();

      setting.enabled = false;

      // Nothing the seller holds is hidden: the balance, its lots and what a purchase can use.
      const shown = await wallets.getPrepaidBalance(SELLER);
      expect(shown.prepaidBalanceAmount).toBe("30.00");
      expect(shown.lots.map((lot) => [lot.fundingId, lot.spendableAmount])).toEqual([
        ["wfp_1", "10.00"],
        ["wfp_2", "16.00"],
      ]);
      const wallet = { account_id: SELLER, available_balance_amount: "5.00", prepaid_balance_amount: "30.00" };
      expect((await wallets.getWalletSpendable(wallet as never)).spendableAmount).toBe("31.00");

      // A checkout still spends added funds first, oldest lot first.
      expect((await hold(wallets, "hold_1", "12.00")).heldAmount).toBe("12.00");
      expect((await wallets.loadWalletState(SELLER)).spendHolds[0]).toMatchObject({
        prepaidPortions: [
          { fundingId: "wfp_1", amount: "10.00" },
          { fundingId: "wfp_2", amount: "2.00" },
        ],
      });
      await spend(wallets, "led_spend", "12.00", "hold_1");
      await wallets.releaseSpendHold({ accountId: SELLER, holdId: "hold_1", reason: "payment-captured" }, context);
      // So does a label, and a refunded label goes back to the same funds.
      const label = {
        accountId: SELLER,
        kind: "platform-purchase" as const,
        amount: "3.00",
        currencyCode: "usd" as const,
        fundsStatus: "available" as const,
        postedAt: AT,
      };
      await wallets.postEntry(
        { ...label, ledgerEntryId: "led_label" as never, direction: "debit", spendFromPrepaid: true },
        context,
      );
      const spent = await wallets.loadWalletState(SELLER);
      expect([spent.prepaidBalanceAmount, spent.availableBalanceAmount]).toEqual(["15.00", "5.00"]);
      await wallets.postEntry(
        {
          ...label,
          ledgerEntryId: "led_label_refund" as never,
          direction: "credit",
          refundOfLedgerEntryId: "led_label" as never,
        },
        context,
      );
      const returned = await wallets.loadWalletState(SELLER);
      expect([returned.prepaidBalanceAmount, returned.availableBalanceAmount]).toEqual(["18.00", "5.00"]);

      // No new funding, refund or dispute is written. The refund reserved earlier stays set aside.
      await expect(fund(wallets, "wfp_3", "5.00")).rejects.toThrow("Prepaid Balance is not turned on.");
      expect(await wallets.reservePrepaidRefund(refundOf("wfp_2", "wfr_2", "1.00"), context)).toEqual({
        outcome: "refused",
        reason: "unavailable",
      });
      const paidRefund = { ...refundOf("wfp_2", "wfr_1", "4.00"), reservationId: "prr_wfp_2_wfr_1", factId: "fact_1" };
      await expect(wallets.commitPrepaidRefund(paidRefund, context)).rejects.toThrow(
        "Prepaid Balance is not turned on.",
      );
      const waiting = await wallets.getPrepaidBalance(SELLER);
      expect(waiting.refundReservations.map((reservation) => reservation.status)).toEqual(["active"]);
      expect(waiting.lots[1]).toMatchObject({ reservedForRefundAmount: "4.00" });
      expect(await prepaidEvents()).toEqual(before);

      // Turned on again, the paid refund is debited once and nothing was lost in between.
      setting.enabled = true;
      expect(await wallets.commitPrepaidRefund(paidRefund, context)).toEqual({ outcome: "committed" });
      const after = await wallets.loadWalletState(SELLER);
      expect([after.prepaidBalanceAmount, after.availableBalanceAmount]).toEqual(["14.00", "5.00"]);
    });

    it("still takes back a lost dispute recorded before it was turned off, once its hold ends", async () => {
      const { wallets, setting, prepaidEvents } = compose();
      await fund(wallets, "wfp_1", "10.00");
      await hold(wallets, "hold_1", "4.00");
      await wallets.recordPrepaidDisputeLost(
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
      expect((await wallets.getPrepaidBalance(SELLER)).disputes[0]).toMatchObject({ status: "pending" });

      setting.enabled = false;
      await wallets.releaseSpendHold({ accountId: SELLER, holdId: "hold_1", reason: "payment-failed" }, context);

      // The loss was already on the wallet, so it is not left waiting for the setting.
      const state = await wallets.loadWalletState(SELLER);
      expect([state.prepaidBalanceAmount, state.availableBalanceAmount]).toEqual(["0.00", "-15.89"]);
      expect((await prepaidEvents()).at(-1)).toBe("settlement.wallet.prepaid-clawed-back.v1");
    });
  });

  it("is off unless the deployment setting is exactly true", () => {
    expect(isPrepaidBalanceEnabled({})).toBe(false);
    expect(isPrepaidBalanceEnabled({ SETTLEMENT_PREPAID_BALANCE_ENABLED: "1" })).toBe(false);
    expect(isPrepaidBalanceEnabled({ SETTLEMENT_PREPAID_BALANCE_ENABLED: "TRUE" })).toBe(false);
    expect(isPrepaidBalanceEnabled({ SETTLEMENT_PREPAID_BALANCE_ENABLED: "true" })).toBe(true);
    const { eventStore } = createInMemoryEventStore();
    const byDefault = createWalletRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: async () => ({ rows: [] }) } as never,
    });
    expect(byDefault.prepaidBalanceEnabled()).toBe(isPrepaidBalanceEnabled());
  });
});
