import { describe, expect, it, vi } from "vitest";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { createWalletRuntime } from "../../api/runtime";
import { buildSettlementWalletFundingSourceHandlers } from "./wallet-funding-source-projection";

const SELLER = "acc_seller" as AccountId;
const OCCURRED_AT = "2026-12-01T00:00:00.000Z";

const funding = {
  fundingId: "wfp_1",
  accountId: SELLER,
  requestedAmount: "25.00",
  feeAmount: "0.89",
  grossAmount: "25.89",
  currencyCode: "usd",
  processorPaymentReference: "pi_1",
  occurredAt: OCCURRED_AT,
};

let sequence = 0;
function fact(type: string, data: Record<string, unknown>) {
  sequence += 1;
  return buildTransportEvent(type, data, {
    id: `evt_${sequence}`,
    streamId: "payments.wallet-funding-wfp_1",
    streamVersion: sequence,
    globalPosition: String(sequence),
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_test", forAccountId: SELLER },
    trace: {},
    timing: { occurredAt: OCCURRED_AT, recordedAt: OCCURRED_AT },
  });
}

const captured = () => fact("payments.wallet-funding-captured", funding);
const refunded = (refundAmount = "10.00") =>
  fact("payments.wallet-funding-refunded", {
    ...funding,
    refundId: "wfr_1",
    refundAmount,
    reservationId: "prr_wfp_1_wfr_1",
    processorRefundReference: "re_1",
    factId: "fact_refund_1",
  });
const dispute = (lifecycle: "opened" | "won" | "lost") =>
  fact("payments.wallet-funding-dispute-recorded", {
    ...funding,
    disputeId: "dp_1",
    lifecycle,
    disputeAmount: "25.89",
    disputeFeeAmount: "15.00",
  });

function compose() {
  const { eventStore } = createInMemoryEventStore();
  const wallets = createWalletRuntime({
    eventStore,
    checkpointStore: {} as never,
    db: { query: async () => ({ rows: [] }) } as never,
  });
  const handlers = buildSettlementWalletFundingSourceHandlers(wallets);
  const deliver = (event: ReturnType<typeof fact>) => handlers[event.type]!(event);
  return { wallets, handlers, deliver };
}

describe("settlement wallet funding source projection", () => {
  it("handles exactly the three funding facts that move money", () => {
    expect(Object.keys(compose().handlers).sort()).toEqual([
      "payments.wallet-funding-captured",
      "payments.wallet-funding-dispute-recorded",
      "payments.wallet-funding-refunded",
    ]);
  });

  it("credits the requested amount to Prepaid Balance once, without the card fee", async () => {
    const { wallets, deliver } = compose();
    const event = captured();
    await deliver(event);
    await deliver(event);
    await deliver(captured());

    const state = await wallets.loadWalletState(SELLER);
    expect(state.prepaidBalanceAmount).toBe("25.00");
    expect(state.availableBalanceAmount).toBe("0.00");
    expect(state.totalCreditedAmount).toBe("0.00");
    expect(state.prepaidLots).toEqual([
      expect.objectContaining({
        fundingId: "wfp_1",
        requestedAmount: "25.00",
        feeAmount: "0.89",
        grossAmount: "25.89",
      }),
    ]);
  });

  it("commits a refunded fact against the reservation the authority made, once", async () => {
    const { wallets, deliver } = compose();
    await deliver(captured());
    const context = { tenantId: "tnt_test" as never, audit: { performedByUserId: "usr_test" as never } as never };
    expect(
      await wallets.reservePrepaidRefund(
        { accountId: SELLER, fundingId: "wfp_1", refundId: "wfr_1", amount: "10.00", currencyCode: "usd" },
        context,
      ),
    ).toEqual({ outcome: "reserved", reservationId: "prr_wfp_1_wfr_1" });

    const event = refunded();
    await deliver(event);
    await deliver(event);
    // The authority's own commit for the same refund, after the fact, debits nothing more.
    expect(
      await wallets.commitPrepaidRefund(
        {
          accountId: SELLER,
          reservationId: "prr_wfp_1_wfr_1",
          fundingId: "wfp_1",
          refundId: "wfr_1",
          amount: "10.00",
          currencyCode: "usd",
          factId: "fact_authority",
        },
        context,
      ),
    ).toEqual({ outcome: "committed" });

    const detail = await wallets.getPrepaidBalance(SELLER);
    expect(detail.prepaidBalanceAmount).toBe("15.00");
    expect(detail.lots[0]).toMatchObject({ refundedAmount: "10.00" });
    expect(detail.refundExceptions).toEqual([]);
  });

  it("records a refunded fact with no matching reservation without debiting or blocking later facts", async () => {
    const { wallets, deliver } = compose();
    await deliver(captured());
    await deliver(refunded());
    await deliver(refunded("9.00"));

    const detail = await wallets.getPrepaidBalance(SELLER);
    expect(detail.prepaidBalanceAmount).toBe("25.00");
    expect(detail.refundExceptions).toEqual([
      expect.objectContaining({ refundId: "wfr_1", factId: "fact_refund_1", reason: "reservation-missing" }),
    ]);
    // A later fact of the same funding still applies.
    await deliver(dispute("lost"));
    expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("0.00");
  });

  it("moves no money for an opened or won dispute", async () => {
    const wallets = {
      creditPrepaidFunding: vi.fn(),
      commitPrepaidRefund: vi.fn(),
      recordPrepaidDisputeLost: vi.fn(),
    };
    const handlers = buildSettlementWalletFundingSourceHandlers(wallets);
    await handlers["payments.wallet-funding-dispute-recorded"]!(dispute("opened"));
    await handlers["payments.wallet-funding-dispute-recorded"]!(dispute("won"));
    expect(wallets.recordPrepaidDisputeLost).not.toHaveBeenCalled();
    expect(wallets.creditPrepaidFunding).not.toHaveBeenCalled();
    expect(wallets.commitPrepaidRefund).not.toHaveBeenCalled();
  });

  it("takes a lost dispute and the processor's fee back once", async () => {
    const { wallets, deliver } = compose();
    await deliver(captured());
    await deliver(dispute("opened"));
    const lost = dispute("lost");
    await deliver(lost);
    await deliver(lost);
    await deliver(dispute("lost"));

    const state = await wallets.loadWalletState(SELLER);
    expect(state.prepaidBalanceAmount).toBe("0.00");
    // The $25.00 lot covers all but $0.89 of the $25.89 charge; that and the $15.00 fee are owed.
    expect(state.availableBalanceAmount).toBe("-15.89");
    expect(state.entries.filter((entry) => entry.kind === "fee").map((entry) => entry.amount)).toEqual(["15.00"]);
    expect((await wallets.getPrepaidBalance(SELLER)).disputes).toEqual([
      expect.objectContaining({ disputeId: "dp_1", status: "applied", disputeFeeAmount: "15.00" }),
    ]);
  });

  it("keeps a lost dispute that arrives before its capture and applies it when the capture arrives", async () => {
    const { wallets, deliver } = compose();
    await deliver(dispute("lost"));
    expect((await wallets.getPrepaidBalance(SELLER)).disputes).toEqual([
      expect.objectContaining({ disputeId: "dp_1", status: "pending" }),
    ]);

    await deliver(captured());
    const state = await wallets.loadWalletState(SELLER);
    expect(state.prepaidBalanceAmount).toBe("0.00");
    expect(state.availableBalanceAmount).toBe("-15.89");
  });

  it("passes the fact's own figures and time to the wallet", async () => {
    const wallets = {
      creditPrepaidFunding: vi.fn(),
      commitPrepaidRefund: vi.fn(),
      recordPrepaidDisputeLost: vi.fn(),
    };
    const handlers = buildSettlementWalletFundingSourceHandlers(wallets);
    await handlers["payments.wallet-funding-captured"]!(captured());
    await handlers["payments.wallet-funding-refunded"]!(refunded());
    await handlers["payments.wallet-funding-dispute-recorded"]!(dispute("lost"));

    const context = expect.objectContaining({ tenantId: "tnt_test" });
    expect(wallets.creditPrepaidFunding).toHaveBeenCalledWith(
      {
        accountId: SELLER,
        fundingId: "wfp_1",
        requestedAmount: "25.00",
        feeAmount: "0.89",
        grossAmount: "25.89",
        currencyCode: "usd",
        capturedAt: OCCURRED_AT,
      },
      context,
    );
    expect(wallets.commitPrepaidRefund).toHaveBeenCalledWith(
      {
        accountId: SELLER,
        reservationId: "prr_wfp_1_wfr_1",
        fundingId: "wfp_1",
        refundId: "wfr_1",
        amount: "10.00",
        currencyCode: "usd",
        factId: "fact_refund_1",
        committedAt: OCCURRED_AT,
      },
      context,
    );
    expect(wallets.recordPrepaidDisputeLost).toHaveBeenCalledWith(
      {
        accountId: SELLER,
        disputeId: "dp_1",
        fundingId: "wfp_1",
        disputeAmount: "25.89",
        disputeFeeAmount: "15.00",
        currencyCode: "usd",
        recordedAt: OCCURRED_AT,
      },
      context,
    );
  });
});
