import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { createPrepaidRefundAuthority } from "./prepaid-refund-authority";
import { createWalletRuntime } from "./runtime";

const SELLER = "acc_seller";
const identity = {
  accountId: SELLER,
  fundingId: "wfp_1",
  refundId: "wfr_1",
  currencyCode: "usd",
  amount: "10.00",
} as const;
const reservation = { ...identity, reservationId: "prr_wfp_1_wfr_1" };
const paid = { ...reservation, processorRefundReference: "re_1", processorPaymentReference: "pi_1", factId: "fact_1" };
const failed = {
  ...reservation,
  evidence: "refund-failed",
  processorRefundReference: "re_1",
  processorStatus: "failed",
  evidenceId: "evt_1",
} as const;
const refused = {
  ...reservation,
  evidence: "create-rejected",
  providerRequestId: "req_refused",
  rejectionCode: "charge_disputed",
  absenceEvidenceId: "req_listed",
} as const;
const outside = {
  ...reservation,
  providerRequestId: "req_refused",
  rejectionCode: "charge_disputed",
  absenceEvidenceId: "req_listed",
  outsideRefunds: [{ processorRefundReference: "re_outside", amount: "12.00" }],
  unrelatedAdjustmentIds: [] as readonly string[],
  confirmOnly: false,
} as const;
const failedAfterPaid = {
  ...paid,
  failureReason: "expired_or_canceled_card",
  failureBalanceTransactionReference: "txn_1",
  factId: "fact_failed_1",
} as const;

type AdjustmentPage = Readonly<{
  adjustment_id: string;
  status: string;
  reversal_of_adjustment_id: string | null;
  posted_ledger_entry_id: string;
}>;

function createWallets(prepaidBalanceEnabled: () => boolean = () => true, pages: readonly AdjustmentPage[] = []) {
  const { eventStore } = createInMemoryEventStore();
  const checkpointStore: ProjectionCheckpointStore = {
    loadCheckpoint: async () => ZERO_GLOBAL_POSITION,
    saveCheckpoint: async () => {},
  };
  return createWalletRuntime({
    eventStore,
    checkpointStore,
    db: {
      query: async (sql: string, params: readonly unknown[] = []) => ({
        rows: sql.includes("posted_ledger_entry_id = ANY")
          ? pages.filter((page) => (params[0] as readonly string[]).includes(page.posted_ledger_entry_id))
          : [],
      }),
    } as never,
    prepaidBalanceEnabled,
  });
}

async function fundedWallets(requestedAmount = "25.00", pages: readonly AdjustmentPage[] = []) {
  const wallets = createWallets(() => true, pages);
  await wallets.creditPrepaidFunding(
    {
      accountId: SELLER as AccountId,
      fundingId: "wfp_1",
      requestedAmount,
      feeAmount: "0.89",
      grossAmount: "25.89",
      currencyCode: "usd",
      capturedAt: "2026-12-01T00:00:00.000Z",
    },
    { tenantId: "tnt_test" as never, audit: { performedByUserId: "usr_test" as never, forAccountId: SELLER as never } },
  );
  return wallets;
}

describe("prepaid refund authority", () => {
  it("answers a reservation in exactly the shape Payments stores", async () => {
    const authority = createPrepaidRefundAuthority(await fundedWallets());
    const granted = await authority.reserve(identity);

    expect(granted).toEqual({ outcome: "reserved", reservation });
    if (granted.outcome !== "reserved") throw new Error("expected a reservation");
    expect(Object.keys(granted.reservation).sort()).toEqual([
      "accountId",
      "amount",
      "currencyCode",
      "fundingId",
      "refundId",
      "reservationId",
    ]);
    // A retried call is answered with the same reservation.
    expect(await authority.reserve(identity)).toEqual(granted);
  });

  it("refuses what the lot cannot give, in Payments' words", async () => {
    const authority = createPrepaidRefundAuthority(await fundedWallets("5.00"));
    expect(await authority.reserve(identity)).toEqual({ outcome: "refused", reason: "insufficient-unspent" });
    expect(await createPrepaidRefundAuthority(createWallets()).reserve(identity)).toEqual({
      outcome: "refused",
      reason: "unavailable",
    });
  });

  it("commits a paid refund once and reports it committed on every retry", async () => {
    const wallets = await fundedWallets();
    const authority = createPrepaidRefundAuthority(wallets);
    await authority.reserve(identity);

    expect(await authority.commit(paid)).toEqual({ outcome: "committed" });
    expect(await authority.commit(paid)).toEqual({ outcome: "committed" });
    expect((await wallets.loadWalletState(SELLER as AccountId)).prepaidBalanceAmount).toBe("15.00");
  });

  it("does not call a paid refund settled when no exact reservation matches it", async () => {
    const wallets = await fundedWallets();
    const authority = createPrepaidRefundAuthority(wallets);

    await expect(authority.commit(paid)).rejects.toThrow("prepaid_refund_commit_exception:reservation-missing");
    await authority.reserve(identity);
    await expect(authority.commit({ ...paid, amount: "9.00" })).rejects.toThrow(
      "prepaid_refund_commit_exception:reservation-mismatch",
    );

    const detail = await wallets.getPrepaidBalance(SELLER as AccountId);
    expect(detail.prepaidBalanceAmount).toBe("25.00");
    expect(detail.refundExceptions.map((exception) => exception.reason)).toEqual([
      "reservation-missing",
      "reservation-mismatch",
    ]);
  });

  it("releases a refund that did not happen and gives the money back to the lot", async () => {
    const wallets = await fundedWallets();
    const authority = createPrepaidRefundAuthority(wallets);
    await authority.reserve(identity);

    expect(await authority.release(failed)).toEqual({ outcome: "released" });
    expect(await authority.release(failed)).toEqual({ outcome: "released" });
    expect((await wallets.getPrepaidBalance(SELLER as AccountId)).lots[0]).toMatchObject({
      reservedForRefundAmount: "0.00",
      refundableAmount: "25.00",
    });
    // Released is final: the same refund is not reserved again, and a late payment of it is an exception.
    expect(await authority.reserve(identity)).toEqual({ outcome: "refused", reason: "identity-conflict" });
    await expect(authority.commit(paid)).rejects.toThrow("prepaid_refund_commit_exception:reservation-released");
  });

  it("releases a refund the processor refused to make, once, and never after a commit", async () => {
    const wallets = await fundedWallets();
    const authority = createPrepaidRefundAuthority(wallets);
    await authority.reserve(identity);

    expect(await authority.release(refused)).toEqual({ outcome: "released" });
    expect(await authority.release(refused)).toEqual({ outcome: "released" });
    expect((await wallets.getPrepaidBalance(SELLER as AccountId)).lots[0]).toMatchObject({
      reservedForRefundAmount: "0.00",
      refundableAmount: "25.00",
    });
    expect((await wallets.loadWalletState(SELLER as AccountId)).prepaidBalanceAmount).toBe("25.00");

    const other = { ...identity, refundId: "wfr_2" };
    const otherReservation = { ...other, reservationId: "prr_wfp_1_wfr_2" };
    await authority.reserve(other);
    await authority.commit({ ...paid, ...otherReservation });
    await expect(authority.release({ ...refused, ...otherReservation })).rejects.toThrow(
      "A paid refund cannot be released.",
    );
    await expect(authority.release({ ...refused, absenceEvidenceId: " ", refundId: "wfr_3" })).rejects.toThrow();
  });

  it("credits a committed refund that then failed exactly once, on every retry and in any order with its fact", async () => {
    const wallets = await fundedWallets();
    const authority = createPrepaidRefundAuthority(wallets);
    await authority.reserve(identity);

    // Not committed yet: nothing to return, and the caller is told so.
    await expect(authority.credit(failedAfterPaid)).rejects.toThrow(
      "prepaid_refund_credit_exception:failure-reservation-not-committed",
    );
    expect((await wallets.loadWalletState(SELLER as AccountId)).prepaidBalanceAmount).toBe("25.00");

    await authority.commit(paid);
    expect((await wallets.loadWalletState(SELLER as AccountId)).prepaidBalanceAmount).toBe("15.00");
    await expect(authority.credit({ ...failedAfterPaid, processorRefundReference: "re_other" })).rejects.toThrow(
      "prepaid_refund_credit_exception:failure-reservation-mismatch",
    );
    expect(await Promise.all([authority.credit(failedAfterPaid), authority.credit(failedAfterPaid)])).toEqual([
      { outcome: "credited" },
      { outcome: "credited" },
    ]);
    expect(await authority.credit(failedAfterPaid)).toEqual({ outcome: "credited" });
    // A commit that is asked for again after the credit changes nothing.
    expect(await authority.commit(paid)).toEqual({ outcome: "committed" });

    const state = await wallets.loadWalletState(SELLER as AccountId);
    expect(state.prepaidBalanceAmount).toBe("25.00");
    expect(state.prepaidLots[0]).toMatchObject({ refundedAmount: "0.00" });
    expect(state.prepaidRefundReservations).toEqual([expect.objectContaining({ status: "credited" })]);
    await expect(authority.release(failed)).rejects.toThrow("A paid refund cannot be released.");
    expect(await authority.reserve(identity)).toEqual({ outcome: "refused", reason: "identity-conflict" });
  });

  it("writes no credit while Prepaid Balance is off", async () => {
    let enabled = true;
    const wallets = createWallets(() => enabled);
    const context = {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_test" as never, forAccountId: SELLER as never },
    };
    await wallets.creditPrepaidFunding(
      {
        accountId: SELLER as AccountId,
        fundingId: "wfp_1",
        requestedAmount: "25.00",
        feeAmount: "0.89",
        grossAmount: "25.89",
        currencyCode: "usd",
        capturedAt: "2026-12-01T00:00:00.000Z",
      },
      context,
    );
    const authority = createPrepaidRefundAuthority(wallets);
    await authority.reserve(identity);
    await authority.commit(paid);
    enabled = false;
    await expect(authority.credit(failedAfterPaid)).rejects.toThrow();
    expect((await wallets.loadWalletState(SELLER as AccountId)).prepaidRefundReservations).toEqual([
      expect.objectContaining({ status: "committed" }),
    ]);
    enabled = true;
    expect(await authority.credit(failedAfterPaid)).toEqual({ outcome: "credited" });
  });

  it("passes each call to the wallet for the refund's own account", async () => {
    const wallets = {
      reservePrepaidRefund: vi.fn(async () => ({ outcome: "reserved" as const, reservationId: "prr_wfp_1_wfr_1" })),
      commitPrepaidRefund: vi.fn(async () => ({ outcome: "committed" as const })),
      releasePrepaidRefund: vi.fn(async () => {}),
      creditPrepaidRefundFailure: vi.fn(async () => ({ outcome: "credited" as const })),
      settleOutsidePrepaidRefunds: vi.fn(async () => ({
        outcome: "settled" as const,
        refunds: outside.outsideRefunds,
      })),
    };
    const authority = createPrepaidRefundAuthority(wallets);
    await authority.reserve(identity);
    await authority.commit(paid);
    await authority.release(failed);
    await authority.release(refused);
    await authority.credit(failedAfterPaid);
    await authority.settleOutside(outside);

    const audit = { audit: expect.objectContaining({ forAccountId: SELLER }) };
    expect(wallets.reservePrepaidRefund).toHaveBeenCalledWith(identity, expect.objectContaining(audit));
    expect(wallets.commitPrepaidRefund).toHaveBeenCalledWith(
      { ...reservation, factId: "fact_1", processorRefundReference: "re_1" },
      expect.objectContaining(audit),
    );
    expect(wallets.creditPrepaidRefundFailure).toHaveBeenCalledWith(
      {
        ...reservation,
        processorRefundReference: "re_1",
        failureReason: "expired_or_canceled_card",
        failureBalanceTransactionReference: "txn_1",
        factId: "fact_failed_1",
      },
      expect.objectContaining(audit),
    );
    expect(wallets.settleOutsidePrepaidRefunds).toHaveBeenCalledWith(
      {
        accountId: SELLER,
        fundingId: "wfp_1",
        currencyCode: "usd",
        held: {
          reservationId: "prr_wfp_1_wfr_1",
          refundId: "wfr_1",
          amount: "10.00",
          providerRequestId: "req_refused",
          rejectionCode: "charge_disputed",
          absenceEvidenceId: "req_listed",
        },
        outsideRefunds: [{ processorRefundReference: "re_outside", amount: "12.00" }],
        unrelatedAdjustmentIds: [],
        confirmOnly: false,
      },
      expect.objectContaining(audit),
    );
    expect(wallets.releasePrepaidRefund).toHaveBeenLastCalledWith(
      {
        accountId: SELLER,
        reservationId: "prr_wfp_1_wfr_1",
        fundingId: "wfp_1",
        refundId: "wfr_1",
        amount: "10.00",
        evidence: "create-rejected",
        providerRequestId: "req_refused",
        rejectionCode: "charge_disputed",
        absenceEvidenceId: "req_listed",
      },
      expect.objectContaining(audit),
    );
    expect(wallets.releasePrepaidRefund).toHaveBeenNthCalledWith(
      1,
      {
        accountId: SELLER,
        reservationId: "prr_wfp_1_wfr_1",
        fundingId: "wfp_1",
        refundId: "wfr_1",
        amount: "10.00",
        processorStatus: "failed",
        evidenceId: "evt_1",
      },
      expect.objectContaining(audit),
    );
  });

  it("answers as Payments' own unbound authority does while Prepaid Balance is turned off", async () => {
    const authority = createPrepaidRefundAuthority(createWallets(() => false));
    expect(await authority.reserve(identity)).toEqual({ outcome: "refused", reason: "unavailable" });
    await expect(authority.commit(paid)).rejects.toThrow("Prepaid Balance is not turned on.");
    await expect(authority.release(failed)).rejects.toThrow("Prepaid Balance is not turned on.");
    await expect(authority.release(refused)).rejects.toThrow("Prepaid Balance is not turned on.");
    await expect(authority.credit(failedAfterPaid)).rejects.toThrow("Prepaid Balance is not turned on.");
    await expect(authority.settleOutside(outside)).rejects.toThrow("Prepaid Balance is not turned on.");
  });

  describe("settling refunds made outside Payments", () => {
    const debit = (wallets: ReturnType<typeof createWallets>, ledgerEntryId: string) =>
      wallets.postEntry(
        {
          accountId: SELLER as AccountId,
          ledgerEntryId: ledgerEntryId as never,
          kind: "adjustment",
          direction: "debit",
          amount: "2.00",
          currencyCode: "usd",
          fundsStatus: "available",
          postedAt: "2026-12-02T00:00:00.000Z",
          allowNegativeBalance: true,
        },
        {
          tenantId: "tnt_test" as never,
          audit: { performedByUserId: "usr_test" as never, forAccountId: SELLER as never },
        },
      );
    const page = (id: string, changes: Partial<AdjustmentPage> = {}): AdjustmentPage => ({
      adjustment_id: `adj_${id}`,
      status: "posted",
      reversal_of_adjustment_id: null,
      posted_ledger_entry_id: `led_${id}`,
      ...changes,
    });

    it("takes them off the lot and gives the held refund back once, however often it is asked", async () => {
      const wallets = await fundedWallets();
      const authority = createPrepaidRefundAuthority(wallets);
      await authority.reserve(identity);

      // Asked only whether it is done, it says no and changes nothing.
      expect(await authority.settleOutside({ ...outside, confirmOnly: true })).toEqual({ outcome: "not-settled" });
      expect((await wallets.loadWalletState(SELLER as AccountId)).prepaidBalanceAmount).toBe("25.00");

      const settled = { outcome: "settled", refunds: outside.outsideRefunds };
      expect(await Promise.all([authority.settleOutside(outside), authority.settleOutside(outside)])).toEqual([
        settled,
        settled,
      ]);
      expect(await authority.settleOutside(outside)).toEqual(settled);
      expect(await authority.settleOutside({ ...outside, confirmOnly: true })).toEqual(settled);
      // Asked for more than came off, it says what came off and takes nothing else.
      const more = [...outside.outsideRefunds, { processorRefundReference: "re_b", amount: "1.00" }];
      expect(await authority.settleOutside({ ...outside, outsideRefunds: more })).toEqual(settled);
      expect((await wallets.getPrepaidBalance(SELLER as AccountId)).lots[0]).toMatchObject({
        reservedForRefundAmount: "0.00",
        refundableAmount: "13.00",
      });
      const state = await wallets.loadWalletState(SELLER as AccountId);
      expect([state.prepaidBalanceAmount, state.availableBalanceAmount]).toEqual(["13.00", "0.00"]);
      expect(state.prepaidRefundReservations.map((entry) => entry.status)).toEqual(["released", "committed"]);
      // What is left can go back to the card under a new refund id, and no more than that.
      expect(await authority.reserve({ ...identity, refundId: "wfr_2", amount: "13.01" })).toEqual({
        outcome: "refused",
        reason: "insufficient-unspent",
      });
      expect(await authority.reserve({ ...identity, refundId: "wfr_2", amount: "13.00" })).toMatchObject({
        outcome: "reserved",
      });
    });

    it("refuses, changing nothing, what the lot cannot cover or what is not held", async () => {
      const wallets = await fundedWallets();
      const authority = createPrepaidRefundAuthority(wallets);
      const refused = (reason: string) => ({ outcome: "refused", reason, adjustments: [] });
      expect(await authority.settleOutside(outside)).toEqual(refused("identity-conflict"));
      await authority.reserve(identity);
      expect(
        await authority.settleOutside({
          ...outside,
          outsideRefunds: [{ processorRefundReference: "re_outside", amount: "25.01" }],
        }),
      ).toEqual(refused("insufficient-unspent"));
      await authority.release(failed);
      expect(await authority.settleOutside(outside)).toEqual(refused("reservation-not-held"));
      expect((await wallets.loadWalletState(SELLER as AccountId)).prepaidBalanceAmount).toBe("25.00");
    });

    it("names the debits an operator posted since the funding until each is reversed or set apart", async () => {
      const wallets = await fundedWallets("25.00", [
        page("open"),
        page("reversed", { status: "reversed" }),
        page("reversal", { reversal_of_adjustment_id: "adj_credit" }),
      ]);
      const authority = createPrepaidRefundAuthority(wallets);
      await authority.reserve(identity);
      for (const id of ["led_open", "led_reversed", "led_reversal", "led_no_page"]) await debit(wallets, id);
      const posted = { amount: "2.00", postedAt: "2026-12-02T00:00:00.000Z" };

      expect(await authority.settleOutside(outside)).toEqual({
        outcome: "refused",
        reason: "adjustment-review-required",
        adjustments: [
          { adjustmentId: "adj_open", ledgerEntryId: "led_open", ...posted },
          { adjustmentId: null, ledgerEntryId: "led_no_page", ...posted },
        ],
      });
      // Naming one leaves the other, whose page has not caught up, in question.
      expect(await authority.settleOutside({ ...outside, unrelatedAdjustmentIds: ["adj_open"] })).toMatchObject({
        reason: "adjustment-review-required",
        adjustments: [{ adjustmentId: null, ledgerEntryId: "led_no_page" }],
      });
      expect((await wallets.loadWalletState(SELLER as AccountId)).prepaidBalanceAmount).toBe("25.00");
    });

    it("settles beside debits the operator says are about something else", async () => {
      const wallets = await fundedWallets("25.00", [page("open"), page("reversed", { status: "reversed" })]);
      const authority = createPrepaidRefundAuthority(wallets);
      await authority.reserve(identity);
      for (const id of ["led_open", "led_reversed"]) await debit(wallets, id);
      expect(await authority.settleOutside({ ...outside, unrelatedAdjustmentIds: ["adj_open"] })).toMatchObject({
        outcome: "settled",
      });
      const state = await wallets.loadWalletState(SELLER as AccountId);
      expect([state.prepaidBalanceAmount, state.availableBalanceAmount]).toEqual(["13.00", "-4.00"]);
    });
  });
});
