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
  processorRefundReference: "re_1",
  processorStatus: "failed",
  evidenceId: "evt_1",
} as const;

function createWallets(prepaidBalanceEnabled: () => boolean = () => true) {
  const { eventStore } = createInMemoryEventStore();
  const checkpointStore: ProjectionCheckpointStore = {
    loadCheckpoint: async () => ZERO_GLOBAL_POSITION,
    saveCheckpoint: async () => {},
  };
  return createWalletRuntime({
    eventStore,
    checkpointStore,
    db: { query: async () => ({ rows: [] }) } as never,
    prepaidBalanceEnabled,
  });
}

async function fundedWallets(requestedAmount = "25.00") {
  const wallets = createWallets();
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

  it("passes each call to the wallet for the refund's own account", async () => {
    const wallets = {
      reservePrepaidRefund: vi.fn(async () => ({ outcome: "reserved" as const, reservationId: "prr_wfp_1_wfr_1" })),
      commitPrepaidRefund: vi.fn(async () => ({ outcome: "committed" as const })),
      releasePrepaidRefund: vi.fn(async () => {}),
    };
    const authority = createPrepaidRefundAuthority(wallets);
    await authority.reserve(identity);
    await authority.commit(paid);
    await authority.release(failed);

    const audit = { audit: expect.objectContaining({ forAccountId: SELLER }) };
    expect(wallets.reservePrepaidRefund).toHaveBeenCalledWith(identity, expect.objectContaining(audit));
    expect(wallets.commitPrepaidRefund).toHaveBeenCalledWith(
      { ...reservation, factId: "fact_1" },
      expect.objectContaining(audit),
    );
    expect(wallets.releasePrepaidRefund).toHaveBeenCalledWith(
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
  });
});
