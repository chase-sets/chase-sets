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
const refundFailed = (patch: Record<string, unknown> = {}) =>
  fact("payments.wallet-funding-refund-failed", {
    ...funding,
    refundId: "wfr_1",
    refundAmount: "10.00",
    reservationId: "prr_wfp_1_wfr_1",
    processorRefundReference: "re_1",
    failureReason: "expired_or_canceled_card",
    failureBalanceTransactionReference: "txn_1",
    factId: "fact_refund_failed_1",
    ...patch,
  });
const dispute = (lifecycle: "opened" | "won" | "lost") =>
  fact("payments.wallet-funding-dispute-recorded", {
    ...funding,
    disputeId: "dp_1",
    lifecycle,
    disputeAmount: "25.89",
    disputeFeeAmount: "15.00",
  });

/**
 * Kept facts in memory, in the order they were kept, as the table's sequence orders them, with the
 * table's rule for when an account that failed is tried again.
 */
function createKeptFacts() {
  type Row = { fact: WalletFundingFact; heldReason: string | null; attemptCount: number; nextAttemptAt: number | null };
  const rows: Row[] = [];
  const waitingRows = () => rows.filter((row) => row.heldReason === null);
  const waiting = () => waitingRows().map((row) => row.fact);
  const oldest = (accountId: string) => waitingRows().find((row) => row.fact.accountId === accountId);
  const store: KeptWalletFundingFactStore = {
    keep: async (fact, heldReason) => {
      if (!rows.some((row) => row.fact.eventId === fact.eventId))
        rows.push({ fact, heldReason: heldReason ?? null, attemptCount: 0, nextAttemptAt: null });
    },
    listForAccount: async (accountId) => waiting().filter((fact) => fact.accountId === accountId),
    listDueAccounts: async (limit, now) =>
      [...new Set(waiting().map((fact) => fact.accountId))]
        .map((accountId, order) => ({ accountId, order, nextAttemptAt: oldest(accountId)!.nextAttemptAt }))
        .filter((account) => account.nextAttemptAt === null || account.nextAttemptAt <= Date.parse(now))
        .sort((a, b) => (a.nextAttemptAt ?? -1) - (b.nextAttemptAt ?? -1) || a.order - b.order)
        .slice(0, limit)
        .map((account) => account.accountId),
    waitsAfterFailure: async (accountId, now) => (oldest(accountId)?.nextAttemptAt ?? 0) > Date.parse(now),
    recordFailure: async (accountId, now) => {
      const row = oldest(accountId);
      if (!row) return;
      row.nextAttemptAt = Date.parse(now) + Math.min(60, 2 ** Math.min(row.attemptCount, 6)) * 60_000;
      row.attemptCount += 1;
    },
    listHeldFundingIds: async (accountId) => [
      ...new Set(
        rows
          .filter((row) => row.heldReason === "refund-without-reservation" && row.fact.accountId === accountId)
          .map((row) => row.fact.fundingId),
      ),
    ],
    hold: async (eventId, heldReason) => {
      const row = rows.find((candidate) => candidate.fact.eventId === eventId);
      if (row && row.heldReason === null) row.heldReason = heldReason;
    },
    remove: async (eventId) => {
      const index = rows.findIndex((row) => row.fact.eventId === eventId);
      if (index >= 0) rows.splice(index, 1);
    },
    count: async () => rows.length,
  };
  return {
    store,
    /** Facts waiting to be applied, oldest first. */
    get facts() {
      return waiting();
    },
    /** Facts held for an operator, oldest first. */
    get held() {
      return rows.filter((row) => row.heldReason !== null);
    },
    /** How often each waiting fact has failed, oldest first. */
    get attempts() {
      return waitingRows().map((row) => [row.fact.eventId, row.attemptCount] as const);
    },
  };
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
  const clock = { at: Date.parse(OCCURRED_AT) };
  const now = () => new Date(clock.at);
  /** What Payments says of a failed refund: nothing stands against it unless a test says otherwise. */
  const payments: { hold: "contradicted" | "unverified" | null | Error; asked: string[] } = { hold: null, asked: [] };
  const refundHold = async (fundingId: string, refundId: string) => {
    payments.asked.push(`${fundingId}:${refundId}`);
    if (payments.hold instanceof Error) throw payments.hold;
    return payments.hold;
  };
  const handlers = buildSettlementWalletFundingSourceHandlers(wallets, kept.store, { now, refundHold });
  const deliver = (event: ReturnType<typeof fact>) => handlers[event.type]!(event);
  /** One catch-up pass at the clock's time. */
  const catchUp = (limit = 100) => applyKeptWalletFundingFacts(wallets, kept.store, { limit, now, refundHold });
  const wait = (minutes: number) => {
    clock.at += minutes * 60_000;
  };
  return { wallets, handlers, deliver, setting, kept, eventStore, catchUp, wait, payments, now };
}

function fakeWallets() {
  return {
    prepaidBalanceEnabled: () => true,
    creditPrepaidFunding: vi.fn(),
    commitPrepaidRefund: vi.fn(),
    creditPrepaidRefundFailure: vi.fn(),
    recordPrepaidDisputeLost: vi.fn(),
    loadWalletState: vi.fn(async () => ({ prepaidLots: [] }) as never),
  };
}

describe("settlement wallet funding source projection", () => {
  it("handles exactly the four funding facts that move money", () => {
    expect(Object.keys(compose().handlers).sort()).toEqual([
      "payments.wallet-funding-captured",
      "payments.wallet-funding-dispute-recorded",
      "payments.wallet-funding-refund-failed",
      "payments.wallet-funding-refunded",
    ]);
  });

  describe("a refund that failed after it was paid", () => {
    const reserve = (wallets: ReturnType<typeof compose>["wallets"]) =>
      wallets.reservePrepaidRefund(
        { accountId: SELLER, fundingId: "wfp_1", refundId: "wfr_1", amount: "10.00", currencyCode: "usd" },
        { tenantId: "tnt_test" as never, audit: { performedByUserId: "usr_test" as never, forAccountId: SELLER } },
      );

    it("returns the refunded amount to Prepaid Balance once, however often it is delivered", async () => {
      const { wallets, deliver } = compose();
      await deliver(captured());
      await reserve(wallets);
      await deliver(refunded());
      expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("15.00");
      const event = refundFailed();
      await deliver(event);
      await deliver(event);
      await deliver(refundFailed());
      // The refund's own fact arriving again after the failure changes nothing either.
      await deliver(refunded());
      const state = await wallets.loadWalletState(SELLER);
      expect(state.prepaidBalanceAmount).toBe("25.00");
      expect(state.prepaidLots[0]).toMatchObject({ refundedAmount: "0.00" });
      expect(state.prepaidRefundReservations).toEqual([expect.objectContaining({ status: "credited" })]);
      expect(state.prepaidRefundExceptions).toEqual([]);
    });

    it.each([
      ["a refund that was never committed here", {}, false, "failure-reservation-not-committed"],
      ["another processor refund", { processorRefundReference: "re_other" }, true, "failure-reservation-mismatch"],
      ["another amount", { refundAmount: "9.00" }, true, "failure-reservation-mismatch"],
      ["a reservation that does not exist", { reservationId: "prr_wfp_1_wfr_9" }, true, "failure-reservation-missing"],
    ] as const)("records a failure for %s and credits nothing", async (_name, patch, commit, reason) => {
      const { wallets, deliver } = compose();
      await deliver(captured());
      await reserve(wallets);
      if (commit) await deliver(refunded());
      const before = (await wallets.loadWalletState(SELLER)).prepaidBalanceAmount;
      const event = refundFailed(patch);
      await deliver(event);
      await deliver(event);
      const state = await wallets.loadWalletState(SELLER);
      expect(state.prepaidBalanceAmount).toBe(before);
      expect(state.prepaidRefundExceptions.map((exception) => exception.reason)).toEqual([reason]);
    });

    it("keeps the fact in order while turned off and applies it after the refund's own fact", async () => {
      const { wallets, deliver, setting, kept, catchUp } = compose();
      await deliver(captured());
      await reserve(wallets);
      setting.enabled = false;
      await deliver(refunded());
      await deliver(refundFailed());
      expect(kept.facts.map((kept) => kept.eventType)).toEqual([
        "payments.wallet-funding-refunded",
        "payments.wallet-funding-refund-failed",
      ]);
      expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");
      expect((await wallets.loadWalletState(SELLER)).prepaidRefundReservations[0]!.status).toBe("active");
      setting.enabled = true;
      expect(await catchUp(10)).toEqual({ applied: 2, held: 0, failed: 0 });
      const state = await wallets.loadWalletState(SELLER);
      expect(state.prepaidBalanceAmount).toBe("25.00");
      expect(state.prepaidRefundReservations[0]!.status).toBe("credited");
      expect(state.prepaidRefundExceptions).toEqual([]);
      expect(kept.facts).toEqual([]);
    });

    const paidRefund = async (h: ReturnType<typeof compose>) => {
      await h.deliver(captured());
      await reserve(h.wallets);
      await h.deliver(refunded());
      expect((await h.wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("15.00");
    };
    const notCredited = async (h: ReturnType<typeof compose>) => {
      const state = await h.wallets.loadWalletState(SELLER);
      expect(state.prepaidBalanceAmount).toBe("15.00");
      expect(state.prepaidRefundReservations[0]!.status).toBe("committed");
    };

    it("holds the failure for an operator, and credits nothing, while a report that the refund was paid is on record", async () => {
      const h = compose();
      await paidRefund(h);
      h.payments.hold = "contradicted";
      const event = refundFailed();
      await h.deliver(event);
      await h.deliver(event);
      expect(h.payments.asked).toEqual(["wfp_1:wfr_1", "wfp_1:wfr_1"]);
      expect(h.kept.held.map((row) => [row.fact.eventType, row.heldReason])).toEqual([
        ["payments.wallet-funding-refund-failed", "refund-failure-contradicted"],
      ]);
      await notCredited(h);
      // A held fact is never applied by itself, even when Payments later answers otherwise.
      h.payments.hold = null;
      h.wait(120);
      expect(await h.catchUp()).toEqual({ applied: 0, held: 0, failed: 0 });
      await notCredited(h);
      // Only that fact is held: the funding's later facts still apply.
      await h.deliver(dispute("lost"));
      expect((await h.wallets.getPrepaidBalance(SELLER)).disputes).toEqual([
        expect.objectContaining({ disputeId: "dp_1" }),
      ]);
      expect(h.kept.held).toHaveLength(1);
      expect(h.kept.facts).toEqual([]);
    });

    it.each([
      ["a report that it was paid has not been checked yet", "unverified" as const],
      ["Payments cannot be asked", new Error("Payments read failed")],
    ])("keeps the failure waiting, and credits nothing, while %s", async (_name, answer) => {
      const h = compose();
      await paidRefund(h);
      h.payments.hold = answer;
      await h.deliver(refundFailed());
      expect(h.kept.facts.map((kept) => kept.eventType)).toEqual(["payments.wallet-funding-refund-failed"]);
      expect(h.kept.attempts.map(([, attempts]) => attempts)).toEqual([1]);
      await notCredited(h);
      // It is tried again after the wait, and still credits nothing while the answer stands.
      h.wait(2);
      expect(await h.catchUp()).toEqual({ applied: 0, held: 0, failed: 1 });
      await notCredited(h);
      // Once Payments says nothing stands against the failure, the kept fact is applied once.
      h.payments.hold = null;
      h.wait(10);
      expect(await h.catchUp()).toEqual({ applied: 1, held: 0, failed: 0 });
      const state = await h.wallets.loadWalletState(SELLER);
      expect(state.prepaidBalanceAmount).toBe("25.00");
      expect(state.prepaidRefundReservations[0]!.status).toBe("credited");
    });

    it("holds a failure kept while turned off when the contradiction was recorded meanwhile", async () => {
      const h = compose();
      await h.deliver(captured());
      await reserve(h.wallets);
      h.setting.enabled = false;
      await h.deliver(refunded());
      await h.deliver(refundFailed());
      h.payments.hold = "contradicted";
      h.setting.enabled = true;
      expect(await h.catchUp()).toEqual({ applied: 1, held: 1, failed: 0 });
      await notCredited(h);
      expect(h.kept.held.map((row) => row.heldReason)).toEqual(["refund-failure-contradicted"]);
    });

    it("does not return a failed refund to the balance where Payments is not bound", async () => {
      const h = compose();
      await paidRefund(h);
      const unbound = buildSettlementWalletFundingSourceHandlers(h.wallets, h.kept.store, { now: h.now });
      await unbound["payments.wallet-funding-refund-failed"]!(refundFailed());
      expect(h.kept.facts.map((kept) => kept.eventType)).toEqual(["payments.wallet-funding-refund-failed"]);
      await notCredited(h);
      h.wait(120);
      expect(await applyKeptWalletFundingFacts(h.wallets, h.kept.store, { limit: 10, now: h.now })).toEqual({
        applied: 0,
        held: 0,
        failed: 1,
      });
      await notCredited(h);
    });

    it("holds the fact with its funding when that funding was never credited here", async () => {
      const { wallets, deliver, setting, kept, catchUp } = compose({ enabled: false });
      await deliver(captured());
      await deliver(refunded());
      await deliver(refundFailed());
      setting.enabled = true;
      await catchUp(10);
      expect(kept.held.map((row) => row.fact.eventType)).toEqual([
        "payments.wallet-funding-captured",
        "payments.wallet-funding-refunded",
        "payments.wallet-funding-refund-failed",
      ]);
      expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("0.00");
    });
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
    const handlers = buildSettlementWalletFundingSourceHandlers(wallets, createKeptFacts().store, {
      refundHold: async () => null,
    });
    await handlers["payments.wallet-funding-captured"]!(captured());
    await handlers["payments.wallet-funding-refunded"]!(refunded());
    await handlers["payments.wallet-funding-refund-failed"]!(refundFailed());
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
    expect(wallets.creditPrepaidRefundFailure).toHaveBeenCalledWith(
      {
        accountId: SELLER,
        reservationId: "prr_wfp_1_wfr_1",
        fundingId: "wfp_1",
        refundId: "wfr_1",
        amount: "10.00",
        currencyCode: "usd",
        processorRefundReference: "re_1",
        failureReason: "expired_or_canceled_card",
        failureBalanceTransactionReference: "txn_1",
        factId: "fact_refund_failed_1",
        creditedAt: OCCURRED_AT,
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
        processorRefundReference: "re_1",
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
      expect(await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 })).toEqual({
        applied: 0,
        held: 0,
        failed: 0,
      });
      expect(kept.facts).toHaveLength(3);
    });

    it("credits the captured fundings it kept, once, when it is turned on and a worker starts", async () => {
      const { deliver, kept, wallets, setting } = compose({ enabled: false });
      await deliver(captured());
      await deliver(capturedFor(SELLER, "wfp_2", "40.00"));
      await deliver(capturedFor("acc_other", "wfp_3", "5.00"));

      setting.enabled = true;
      expect(await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 })).toEqual({
        applied: 3,
        held: 0,
        failed: 0,
      });
      expect(await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 })).toEqual({
        applied: 0,
        held: 0,
        failed: 0,
      });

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
      expect(await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 })).toEqual({
        applied: 2,
        held: 0,
        failed: 1,
      });

      expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");
      expect((await wallets.loadWalletState("acc_other" as AccountId)).prepaidBalanceAmount).toBe("5.00");
      expect(kept.facts.map((kept) => [kept.fundingId, kept.data.requestedAmount])).toEqual([
        ["wfp_1", "30.00"],
        ["wfp_2", "40.00"],
      ]);
    });

    it("tries an account that failed again after a wait that doubles up to an hour, and never gives up", async () => {
      const { deliver, kept, setting, catchUp, wait } = compose({ enabled: false });
      await deliver(captured());
      // The same funding reported with another amount can never be credited.
      const stuck = capturedFor(SELLER, "wfp_1", "30.00");
      await deliver(stuck);
      setting.enabled = true;
      expect(await catchUp()).toEqual({ applied: 1, held: 0, failed: 1 });

      const waits: number[] = [];
      for (let failure = 2; failure <= 9; failure += 1) {
        let minutes = 0;
        // Passes inside the wait do not touch the account.
        while ((await catchUp()).failed === 0) {
          wait(1);
          minutes += 1;
        }
        waits.push(minutes);
        expect(kept.attempts).toEqual([[stuck.id, failure]]);
      }
      expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
    });

    it("does not let accounts that keep failing take the place of an account that can be applied", async () => {
      const { deliver, kept, wallets, setting, catchUp, wait } = compose({ enabled: false });
      for (const account of ["acc_stuck_1", "acc_stuck_2"]) {
        await deliver(capturedFor(account, `wfp_${account}`, "25.00"));
        await deliver(capturedFor(account, `wfp_${account}`, "30.00"));
      }
      setting.enabled = true;
      // Each pass takes two accounts. The first credits each account's funding and fails its second fact.
      expect(await catchUp(2)).toEqual({ applied: 2, held: 0, failed: 2 });

      setting.enabled = false;
      await deliver(capturedFor("acc_fine", "wfp_fine", "5.00"));
      setting.enabled = true;
      // The account that arrived last is applied on the next pass, though two older ones are stuck.
      expect(await catchUp(2)).toEqual({ applied: 1, held: 0, failed: 0 });
      expect((await wallets.loadWalletState("acc_fine" as AccountId)).prepaidBalanceAmount).toBe("5.00");

      // Once their wait is over the stuck accounts are tried again, after any account that has not failed.
      wait(1);
      setting.enabled = false;
      await deliver(capturedFor("acc_late", "wfp_late", "7.00"));
      setting.enabled = true;
      expect(await catchUp(2)).toEqual({ applied: 1, held: 0, failed: 1 });
      expect((await wallets.loadWalletState("acc_late" as AccountId)).prepaidBalanceAmount).toBe("7.00");
      expect(kept.attempts.map(([, attempts]) => attempts).sort()).toEqual([1, 2]);
    });

    it("keeps an arriving fact behind a kept fact of its account that cannot be applied, without failing", async () => {
      const { deliver, kept, wallets, setting, wait } = compose({ enabled: false });
      await deliver(captured());
      const stuck = capturedFor(SELLER, "wfp_1", "30.00");
      await deliver(stuck);
      setting.enabled = true;

      // Another funding of the same account arrives. Its own stream goes on: it is kept, in order.
      const second = capturedFor(SELLER, "wfp_2", "40.00");
      await expect(deliver(second)).resolves.toBeUndefined();
      expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");
      expect(kept.facts.map((kept) => kept.eventId)).toEqual([stuck.id, second.id]);
      expect(kept.attempts).toEqual([
        [stuck.id, 1],
        [second.id, 0],
      ]);

      // While the account waits, a further fact is kept behind without another attempt.
      const third = capturedFor(SELLER, "wfp_3", "1.00");
      await deliver(third);
      expect(kept.facts.map((kept) => kept.eventId)).toEqual([stuck.id, second.id, third.id]);
      expect(kept.attempts[0]).toEqual([stuck.id, 1]);

      // Another account's fact still applies while this one is stuck, and after the wait this account is tried again.
      await deliver(capturedFor("acc_other", "wfp_other", "5.00"));
      expect((await wallets.loadWalletState("acc_other" as AccountId)).prepaidBalanceAmount).toBe("5.00");
      wait(1);
      await deliver(capturedFor("acc_other", "wfp_other_2", "5.00"));
      expect(kept.attempts[0]).toEqual([stuck.id, 2]);
      expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("25.00");
    });

    it("still fails an arriving fact that cannot be applied when nothing of its account is kept", async () => {
      const { deliver, kept } = compose();
      await deliver(captured());
      await expect(deliver(capturedFor(SELLER, "wfp_1", "30.00"))).rejects.toThrow();
      expect(kept.facts).toEqual([]);
    });

    const context = { tenantId: "tnt_test" as never, audit: { performedByUserId: "usr_test" as never } as never };
    const reserve = (wallets: ReturnType<typeof compose>["wallets"]) =>
      wallets.reservePrepaidRefund(
        { accountId: SELLER, fundingId: "wfp_1", refundId: "wfr_1", amount: "10.00", currencyCode: "usd" },
        context,
      );

    it("applies a paid refund and a lost dispute kept after it was turned off, in the order they arrived", async () => {
      const { deliver, kept, wallets, setting, eventStore } = compose();
      await deliver(captured());
      expect(await reserve(wallets)).toEqual({ outcome: "reserved", reservationId: "prr_wfp_1_wfr_1" });

      setting.enabled = false;
      await deliver(refunded());
      await deliver(
        fact("payments.wallet-funding-dispute-recorded", {
          ...funding,
          disputeId: "dp_1",
          lifecycle: "lost",
          disputeAmount: "15.89",
          disputeFeeAmount: "15.00",
        }),
      );
      // Off: nothing moved. The reservation still sets its $10.00 aside, so it cannot be spent.
      const waiting = await wallets.getPrepaidBalance(SELLER);
      expect(waiting.prepaidBalanceAmount).toBe("25.00");
      expect(waiting.lots[0]).toMatchObject({ reservedForRefundAmount: "10.00", spendableAmount: "15.00" });
      expect(waiting.disputes).toEqual([]);

      setting.enabled = true;
      expect(await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 })).toEqual({
        applied: 2,
        held: 0,
        failed: 0,
      });

      // The refund is debited before the dispute is taken back, so the lot covers $15.00 of the
      // $15.89 dispute; the other $0.89 and the $15.00 fee are owed from available balance.
      const detail = await wallets.getPrepaidBalance(SELLER);
      expect(detail.prepaidBalanceAmount).toBe("0.00");
      expect(detail.lots[0]).toMatchObject({ refundedAmount: "10.00", clawedBackAmount: "15.00" });
      expect(detail.refundExceptions).toEqual([]);
      expect((await wallets.loadWalletState(SELLER)).availableBalanceAmount).toBe("-15.89");
      const prepaidEvents = (await eventStore.readStream({ streamId: `settlement.wallet-${SELLER}` }))
        .map((event) => event.eventType)
        .filter((type) => type.startsWith("settlement.wallet.prepaid-"));
      expect(prepaidEvents).toEqual([
        "settlement.wallet.prepaid-funded.v1",
        "settlement.wallet.prepaid-refund-reserved.v1",
        "settlement.wallet.prepaid-refund-committed.v1",
        "settlement.wallet.prepaid-dispute-lost-recorded.v1",
        "settlement.wallet.prepaid-clawed-back.v1",
      ]);
      expect(kept.facts).toEqual([]);
    });

    it("does not credit a funding whose refund was paid before it was credited, and holds its facts", async () => {
      const { deliver, kept, wallets, setting } = compose({ enabled: false });
      await deliver(captured());
      // Nothing here reserved this refund: no lot existed to reserve it against.
      await deliver(refunded());
      await deliver(capturedFor(SELLER, "wfp_2", "40.00"));

      setting.enabled = true;
      expect(await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 })).toEqual({
        applied: 1,
        held: 2,
        failed: 0,
      });

      // The account's other funding is credited. The refunded one is not: crediting it in full
      // would show money that has already gone back to the card.
      const state = await wallets.loadWalletState(SELLER);
      expect(state.prepaidLots.map((lot) => lot.fundingId)).toEqual(["wfp_2"]);
      expect(state.prepaidBalanceAmount).toBe("40.00");
      expect(state.prepaidRefundExceptions).toEqual([]);
      expect(kept.held.map((row) => [row.fact.eventType, row.fact.fundingId, row.heldReason])).toEqual([
        ["payments.wallet-funding-captured", "wfp_1", "refund-without-reservation"],
        ["payments.wallet-funding-refunded", "wfp_1", "refund-without-reservation"],
      ]);

      // A later fact about that funding is held too, and no pass applies a held fact.
      await deliver(dispute("lost"));
      expect(kept.held).toHaveLength(3);
      expect(await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 })).toEqual({
        applied: 0,
        held: 0,
        failed: 0,
      });
      const after = await wallets.loadWalletState(SELLER);
      expect([after.prepaidBalanceAmount, after.availableBalanceAmount]).toEqual(["40.00", "0.00"]);
      expect(after.prepaidDisputes).toEqual([]);
    });

    it("holds a paid refund that arrives, turned on, before its kept funding was credited", async () => {
      const { deliver, kept, wallets, setting } = compose({ enabled: false });
      await deliver(captured());
      setting.enabled = true;
      await deliver(refunded());

      expect((await wallets.loadWalletState(SELLER)).prepaidLots).toEqual([]);
      expect(kept.held.map((row) => row.fact.eventType)).toEqual([
        "payments.wallet-funding-captured",
        "payments.wallet-funding-refunded",
      ]);
    });

    it("applies a replayed capture and refund of a funding the wallet already holds without holding them", async () => {
      const { deliver, kept, wallets, setting } = compose();
      const capture = captured();
      const refund = refunded();
      await deliver(capture);
      await reserve(wallets);
      await deliver(refund);
      expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("15.00");

      setting.enabled = false;
      await deliver(capture);
      await deliver(refund);
      setting.enabled = true;
      expect(await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 })).toEqual({
        applied: 2,
        held: 0,
        failed: 0,
      });

      expect(kept.held).toEqual([]);
      const detail = await wallets.getPrepaidBalance(SELLER);
      expect(detail.prepaidBalanceAmount).toBe("15.00");
      expect(detail.refundExceptions).toEqual([]);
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
