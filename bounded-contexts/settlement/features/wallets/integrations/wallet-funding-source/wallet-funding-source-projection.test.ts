import { describe, expect, it, vi } from "vitest";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { createWalletRuntime } from "../../api/runtime";
import {
  applyKeptWalletFundingFacts,
  buildSettlementWalletFundingSourceHandlers,
  type KeptWalletFundingFactStore,
  type WalletFundingFact,
} from "./wallet-funding-source-projection";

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
    streamId: `payments.wallet-funding-${String(data.fundingId)}`,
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

/** Kept facts in memory, in the order they were kept, as the table's sequence orders them. */
function createKeptFacts() {
  const facts: WalletFundingFact[] = [];
  const store: KeptWalletFundingFactStore = {
    keep: async (kept) => {
      if (!facts.some((candidate) => candidate.eventId === kept.eventId)) facts.push(kept);
    },
    listForAccount: async (accountId) => facts.filter((candidate) => candidate.accountId === accountId),
    listOldest: async (limit) => facts.slice(0, limit),
    remove: async (eventId) => {
      const index = facts.findIndex((candidate) => candidate.eventId === eventId);
      if (index >= 0) facts.splice(index, 1);
    },
    count: async () => facts.length,
  };
  return { facts, store };
}

function compose(options: { enabled?: boolean } = {}) {
  const { eventStore } = createInMemoryEventStore();
  const setting = { enabled: options.enabled ?? true };
  const wallets = createWalletRuntime({
    eventStore,
    checkpointStore: {} as never,
    db: { query: async () => ({ rows: [] }) } as never,
    prepaidBalanceEnabled: () => setting.enabled,
  });
  const kept = createKeptFacts();
  const handlers = buildSettlementWalletFundingSourceHandlers(wallets, kept.store);
  const deliver = (event: ReturnType<typeof fact>) => handlers[event.type]!(event);
  return { wallets, handlers, deliver, setting, kept, eventStore };
}

function fakeWallets() {
  return {
    prepaidBalanceEnabled: () => true,
    creditPrepaidFunding: vi.fn(),
    commitPrepaidRefund: vi.fn(),
    recordPrepaidDisputeLost: vi.fn(),
  };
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
    const wallets = fakeWallets();
    const handlers = buildSettlementWalletFundingSourceHandlers(wallets, createKeptFacts().store);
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
    const wallets = fakeWallets();
    const handlers = buildSettlementWalletFundingSourceHandlers(wallets, createKeptFacts().store);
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

  describe("while Prepaid Balance is turned off", () => {
    const capturedFor = (accountId: string, fundingId: string, requestedAmount = "25.00") =>
      fact("payments.wallet-funding-captured", { ...funding, accountId, fundingId, requestedAmount });

    it("writes nothing to any wallet and keeps the facts that move money, in order", async () => {
      const { deliver, kept, eventStore, wallets } = compose({ enabled: false });
      const capture = captured();
      await deliver(capture);
      await deliver(capture);
      await deliver(dispute("opened"));
      await deliver(refunded());
      await deliver(dispute("lost"));

      // No wallet stream was opened or appended to: nothing a reader of wallet events could meet.
      expect(await eventStore.readStream({ streamId: `settlement.wallet-${SELLER}` })).toEqual([]);
      expect((await wallets.loadWalletState(SELLER)).accountId).toBeNull();
      expect(kept.facts.map((kept) => kept.eventType)).toEqual([
        "payments.wallet-funding-captured",
        "payments.wallet-funding-refunded",
        "payments.wallet-funding-dispute-recorded",
      ]);
      // Catching up while it is still off applies nothing either.
      expect(await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 })).toEqual({ applied: 0, failed: 0 });
      expect(kept.facts).toHaveLength(3);
    });

    it("credits the captured fundings it kept, once, when it is turned on and a worker starts", async () => {
      const { deliver, kept, wallets, setting } = compose({ enabled: false });
      await deliver(captured());
      await deliver(capturedFor(SELLER, "wfp_2", "40.00"));
      await deliver(capturedFor("acc_other", "wfp_3", "5.00"));

      setting.enabled = true;
      expect(await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 })).toEqual({ applied: 3, failed: 0 });
      expect(await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 })).toEqual({ applied: 0, failed: 0 });

      expect(kept.facts).toEqual([]);
      const seller = await wallets.loadWalletState(SELLER);
      expect(seller.prepaidBalanceAmount).toBe("65.00");
      expect(seller.prepaidLots.map((lot) => lot.fundingId)).toEqual(["wfp_1", "wfp_2"]);
      expect((await wallets.loadWalletState("acc_other" as AccountId)).prepaidBalanceAmount).toBe("5.00");
    });

    it("applies an account's kept facts before a fact that arrives after it is turned on", async () => {
      const { deliver, kept, wallets, setting } = compose({ enabled: false });
      await deliver(captured());
      await deliver(capturedFor("acc_other", "wfp_3", "5.00"));

      setting.enabled = true;
      // The lost dispute needs its lot: the kept capture is credited first, then the dispute applies.
      await deliver(dispute("lost"));

      const state = await wallets.loadWalletState(SELLER);
      expect(state.prepaidLots).toHaveLength(1);
      expect(state.prepaidBalanceAmount).toBe("0.00");
      expect(state.availableBalanceAmount).toBe("-15.89");
      // The arriving fact also applied what was kept for another account.
      expect((await wallets.loadWalletState("acc_other" as AccountId)).prepaidBalanceAmount).toBe("5.00");
      expect(kept.facts).toEqual([]);
    });

    it("applies a kept fact again without effect when the same fact is redelivered", async () => {
      const { deliver, kept, wallets, setting } = compose({ enabled: false });
      const capture = captured();
      await deliver(capture);
      setting.enabled = true;
      await deliver(capture);
      await deliver(capture);

      expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");
      expect(kept.facts).toEqual([]);
    });

    it("leaves a kept fact that cannot be applied, and that account's later facts, for an operator", async () => {
      const { deliver, kept, wallets, setting } = compose({ enabled: false });
      await deliver(captured());
      // The same funding reported with another amount can never be credited.
      await deliver(capturedFor(SELLER, "wfp_1", "30.00"));
      await deliver(capturedFor(SELLER, "wfp_2", "40.00"));
      await deliver(capturedFor("acc_other", "wfp_3", "5.00"));

      setting.enabled = true;
      expect(await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 })).toEqual({ applied: 2, failed: 1 });

      expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");
      expect((await wallets.loadWalletState("acc_other" as AccountId)).prepaidBalanceAmount).toBe("5.00");
      expect(kept.facts.map((kept) => [kept.fundingId, kept.data.requestedAmount])).toEqual([
        ["wfp_1", "30.00"],
        ["wfp_2", "40.00"],
      ]);
    });

    it("keeps facts again if it is turned off after being on, and loses none", async () => {
      const { deliver, kept, wallets, setting } = compose({ enabled: true });
      await deliver(captured());
      setting.enabled = false;
      await deliver(capturedFor(SELLER, "wfp_2", "40.00"));
      expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");
      expect(kept.facts).toHaveLength(1);

      setting.enabled = true;
      await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 });
      expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("65.00");
    });
  });
});
