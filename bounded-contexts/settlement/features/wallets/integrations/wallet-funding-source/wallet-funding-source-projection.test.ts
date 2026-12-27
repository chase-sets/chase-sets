import { describe, expect, it, vi } from "vitest";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { createWalletRuntime } from "../../api/runtime";
import { initialWalletState, type WalletState } from "../../domain/domain";
import {
  applyKeptWalletFundingFacts,
  buildSettlementWalletFundingSourceHandlers,
  KEPT_FACT_APPLYING_SECONDS,
  KEPT_FACT_OPERATOR_HOLD_REASON,
  KEPT_FACT_SET_ASIDE_MIN_ATTEMPTS,
  REFUND_FAILURE_CONTRADICTED_HOLD_REASON,
  keptFactSetAsideRefusal,
  walletShowsFact,
  type KeptFactOperatorAction,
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
  type Row = {
    fact: WalletFundingFact;
    heldReason: string | null;
    attemptCount: number;
    nextAttemptAt: number | null;
    applyingUntil: number | null;
    failureReason: string | null;
  };
  type Action = KeptFactOperatorAction | { by: null; reason: string; at: string };
  const rows: Row[] = [];
  /** Every operator action, in the order taken. It outlives the rows. */
  const actions: Array<Action & { action: "set-aside" | "returned" | "applied"; eventId: string; factCount: number }> =
    [];
  const waitingRows = () => rows.filter((row) => row.heldReason === null);
  const waiting = () => waitingRows().map((row) => row.fact);
  const oldest = (accountId: string) => waitingRows().find((row) => row.fact.accountId === accountId);
  const store: KeptWalletFundingFactStore = {
    keep: async (fact, heldReason) => {
      if (!rows.some((row) => row.fact.eventId === fact.eventId))
        rows.push({
          fact,
          heldReason: heldReason ?? null,
          attemptCount: 0,
          nextAttemptAt: null,
          applyingUntil: null,
          failureReason: null,
        });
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
    recordFailure: async (accountId, now, reason) => {
      const row = oldest(accountId);
      if (!row) return;
      row.nextAttemptAt = Date.parse(now) + Math.min(60, 2 ** Math.min(row.attemptCount, 6)) * 60_000;
      row.attemptCount += 1;
      row.failureReason = reason ?? null;
    },
    listHeldFundings: async (accountId) => {
      const held = new Map<string, string>();
      for (const row of rows) {
        if (
          row.heldReason !== null &&
          row.heldReason !== REFUND_FAILURE_CONTRADICTED_HOLD_REASON &&
          row.fact.accountId === accountId &&
          !held.has(row.fact.fundingId)
        )
          held.set(row.fact.fundingId, row.heldReason);
      }
      return [...held].map(([fundingId, heldReason]) => ({ fundingId, heldReason }));
    },
    beginApplying: async (eventId, now) => {
      const row = rows.find((candidate) => candidate.fact.eventId === eventId);
      if (!row) return { outcome: "gone" };
      if (row.heldReason !== null) return { outcome: "held", heldReason: row.heldReason };
      row.applyingUntil = Date.parse(now) + KEPT_FACT_APPLYING_SECONDS * 1_000;
      return { outcome: "begun" };
    },
    find: async (eventId) => {
      const row = rows.find((candidate) => candidate.fact.eventId === eventId);
      return row
        ? {
            fact: row.fact,
            heldReason: row.heldReason,
            attemptCount: row.attemptCount,
            applyingUntil: row.applyingUntil === null ? null : new Date(row.applyingUntil).toISOString(),
          }
        : null;
    },
    setAside: async (eventId, action) => {
      const row = rows.find((candidate) => candidate.fact.eventId === eventId);
      if (
        !row ||
        row.heldReason !== null ||
        row.attemptCount < KEPT_FACT_SET_ASIDE_MIN_ATTEMPTS ||
        (row.applyingUntil !== null && row.applyingUntil > Date.parse(action.at))
      )
        return null;
      row.heldReason = KEPT_FACT_OPERATOR_HOLD_REASON;
      actions.push({ ...action, action: "set-aside", eventId, factCount: 1 });
      return { accountId: row.fact.accountId, fundingId: row.fact.fundingId };
    },
    returnToWaiting: async (eventId, action) => {
      const named = rows.find((candidate) => candidate.fact.eventId === eventId);
      if (named?.heldReason !== KEPT_FACT_OPERATOR_HOLD_REASON) return 0;
      const returned = rows.filter(
        (row) =>
          row.heldReason === KEPT_FACT_OPERATOR_HOLD_REASON &&
          row.fact.accountId === named.fact.accountId &&
          row.fact.fundingId === named.fact.fundingId,
      );
      for (const row of returned)
        Object.assign(row, {
          heldReason: null,
          attemptCount: 0,
          nextAttemptAt: null,
          applyingUntil: null,
          failureReason: null,
        });
      actions.push({ ...action, action: "returned", eventId, factCount: returned.length });
      return returned.length;
    },
    hold: async (eventId, heldReason) => {
      const row = rows.find((candidate) => candidate.fact.eventId === eventId);
      if (row && row.heldReason === null) row.heldReason = heldReason;
    },
    remove: async (eventId, now) => {
      const index = rows.findIndex((row) => row.fact.eventId === eventId);
      if (index < 0) return;
      const [removed] = rows.splice(index, 1);
      if (removed!.heldReason === KEPT_FACT_OPERATOR_HOLD_REASON)
        actions.push({ by: null, reason: "applied", at: now, action: "applied", eventId, factCount: 1 });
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
    /** Why each waiting fact last failed, oldest first. */
    get failureReasons() {
      return waitingRows().map((row) => row.failureReason);
    },
    actions,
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

    it("leaves a failure held for such a report to no operator action on kept facts", async () => {
      const h = compose();
      await paidRefund(h);
      h.payments.hold = "contradicted";
      const event = refundFailed();
      await h.deliver(event);
      const action = { by: "usr_operator", reason: "Asked by the account.", at: h.now().toISOString() };
      expect(keptFactSetAsideRefusal((await h.kept.store.find(event.id))!, action.at)).toEqual({
        reason: "already-held",
      });
      expect(await h.kept.store.setAside(event.id, action)).toBeNull();
      expect(await h.kept.store.returnToWaiting(event.id, action)).toBe(0);
      expect(h.kept.actions).toEqual([]);
      expect(h.kept.held.map((row) => row.heldReason)).toEqual(["refund-failure-contradicted"]);
      await notCredited(h);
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

    describe("when an operator sets aside the fact an account is stuck on", () => {
      const operator = { by: "usr_operator", reason: "The funding was reported twice.", at: OCCURRED_AT };
      /**
       * One account whose second fact can never be applied, with another funding waiting behind it.
       * It has failed often enough to be set aside, and the last pass that tried it has had its time.
       */
      async function stuckAccount() {
        const composed = compose({ enabled: false });
        await composed.deliver(captured());
        const stuck = capturedFor(SELLER, "wfp_1", "30.00");
        await composed.deliver(stuck);
        await composed.deliver(capturedFor(SELLER, "wfp_2", "40.00"));
        composed.setting.enabled = true;
        expect(await composed.catchUp()).toEqual({ applied: 1, held: 0, failed: 1 });
        for (const minutes of [1, 2]) {
          composed.wait(minutes);
          expect(await composed.catchUp()).toEqual({ applied: 0, held: 0, failed: 1 });
        }
        composed.wait(KEPT_FACT_APPLYING_SECONDS / 60);
        const at = () => ({ ...operator, at: composed.now().toISOString() });
        return { ...composed, stuck, at };
      }

      it("applies the account's other fundings and holds later facts of the same funding", async () => {
        const { kept, wallets, catchUp, deliver, stuck, at } = await stuckAccount();

        expect(await kept.store.setAside(stuck.id, at())).toEqual({ accountId: SELLER, fundingId: "wfp_1" });
        // The account no longer waits after a failure: its other funding is credited on the next pass.
        expect(await catchUp()).toEqual({ applied: 1, held: 0, failed: 0 });
        expect((await wallets.loadWalletState(SELLER)).prepaidBalanceAmount).toBe("65.00");

        const lost = dispute("lost");
        await deliver(lost);
        expect(kept.held.map((row) => [row.fact.eventId, row.heldReason])).toEqual([
          [stuck.id, KEPT_FACT_OPERATOR_HOLD_REASON],
          [lost.id, KEPT_FACT_OPERATOR_HOLD_REASON],
        ]);
        const state = await wallets.loadWalletState(SELLER);
        expect([state.prepaidBalanceAmount, state.prepaidDisputes]).toEqual(["65.00", []]);
        expect(await catchUp()).toEqual({ applied: 0, held: 0, failed: 0 });
      });

      it("sets aside only a waiting fact that has failed several times in a row", async () => {
        const { kept, wallets, deliver, setting, stuck, at } = await stuckAccount();
        const [, behind] = kept.facts;

        expect(await kept.store.setAside(behind!.eventId, at())).toBeNull();
        expect(await kept.store.setAside("evt_unknown", at())).toBeNull();
        expect(await kept.store.setAside(stuck.id, at())).not.toBeNull();
        expect(await kept.store.setAside(stuck.id, at())).toBeNull();

        // A fact held because its refund was paid before it was credited is not the operator's to return.
        setting.enabled = false;
        const capture = capturedFor("acc_refunded", "wfp_refunded");
        await deliver(capture);
        await deliver(
          fact("payments.wallet-funding-refunded", {
            ...funding,
            accountId: "acc_refunded",
            fundingId: "wfp_refunded",
            refundId: "wfr_9",
            refundAmount: "5.00",
            reservationId: "prr_wfp_refunded_wfr_9",
            processorRefundReference: "re_9",
            factId: "fact_refund_9",
          }),
        );
        setting.enabled = true;
        await applyKeptWalletFundingFacts(wallets, kept.store, { limit: 100 });
        expect(await kept.store.setAside(capture.id, at())).toBeNull();
        expect(await kept.store.returnToWaiting(capture.id, at())).toBe(0);
      });

      it("does not set aside a fact that failed once or twice, which the next try may still apply", async () => {
        const { deliver, kept, setting, catchUp, wait, now } = compose({ enabled: false });
        await deliver(captured());
        const stuck = capturedFor(SELLER, "wfp_1", "30.00");
        await deliver(stuck);
        setting.enabled = true;
        const at = () => ({ ...operator, at: now().toISOString() });

        for (const [attempts, minutes] of [
          [1, 1],
          [2, 2],
        ] as const) {
          await catchUp();
          wait(KEPT_FACT_APPLYING_SECONDS / 60);
          expect(kept.attempts).toEqual([[stuck.id, attempts]]);
          expect(await kept.store.setAside(stuck.id, at())).toBeNull();
          expect(keptFactSetAsideRefusal((await kept.store.find(stuck.id))!, at().at)).toEqual({
            reason: "not-failing",
          });
          wait(minutes);
        }
        await catchUp();
        wait(KEPT_FACT_APPLYING_SECONDS / 60);
        expect(kept.attempts).toEqual([[stuck.id, KEPT_FACT_SET_ASIDE_MIN_ATTEMPTS]]);
        expect(await kept.store.setAside(stuck.id, at())).not.toBeNull();
      });

      it("records who set a fact aside or returned it and why, and keeps that after the fact is applied", async () => {
        const { kept, catchUp, stuck, at, wait, now } = await stuckAccount();
        const setAside = at();
        await kept.store.setAside(stuck.id, setAside);
        await catchUp();
        wait(30);
        const returned = { ...at(), reason: "The first report was withdrawn." };
        expect(await kept.store.returnToWaiting(stuck.id, returned)).toBe(1);
        expect(kept.actions).toEqual([
          { ...setAside, action: "set-aside", eventId: stuck.id, factCount: 1 },
          { ...returned, action: "returned", eventId: stuck.id, factCount: 1 },
        ]);

        // Once a wallet can take the fact it is applied and its row is gone; the record stays.
        expect(kept.facts.map((fact) => fact.eventId)).toEqual([stuck.id]);
        expect(await applyKeptWalletFundingFacts(fakeWallets(), kept.store, { limit: 100, now })).toEqual({
          applied: 1,
          held: 0,
          failed: 0,
        });
        expect(await kept.store.count()).toBe(0);
        expect(kept.actions.map((action) => [action.action, action.by, action.reason])).toEqual([
          ["set-aside", "usr_operator", "The funding was reported twice."],
          ["returned", "usr_operator", "The first report was withdrawn."],
        ]);
      });

      it("cannot set a fact aside while a pass is applying it, and never applies a fact set aside before that", async () => {
        const { kept, stuck, at, now, wait } = await stuckAccount();
        // The account is due again, and the pass that tried it last has had its time.
        wait(2);
        const seen: Array<unknown> = [];
        // A wallet that, while it is crediting, sees an operator try to set the same fact aside.
        const crediting = {
          ...fakeWallets(),
          creditPrepaidFunding: vi.fn(async (params: { requestedAmount: string }) => {
            if (params.requestedAmount !== "30.00") return;
            seen.push(await kept.store.setAside(stuck.id, at()));
            seen.push(keptFactSetAsideRefusal((await kept.store.find(stuck.id))!, at().at));
          }),
        };
        expect(await applyKeptWalletFundingFacts(crediting, kept.store, { limit: 100, now })).toEqual({
          applied: 2,
          held: 0,
          failed: 0,
        });
        expect(seen).toEqual([
          null,
          {
            reason: "being-applied",
            retry_at: new Date(now().getTime() + KEPT_FACT_APPLYING_SECONDS * 1_000).toISOString(),
          },
        ]);
        expect(kept.actions).toEqual([]);
      });

      it("does not apply a fact an operator set aside after the pass had listed it", async () => {
        const { kept, stuck, at, now, wait } = await stuckAccount();
        wait(2);
        const credited: string[] = [];
        const crediting = {
          ...fakeWallets(),
          creditPrepaidFunding: vi.fn(async (params: { fundingId: string; requestedAmount: string }) => {
            credited.push(`${params.fundingId}:${params.requestedAmount}`);
          }),
        };
        // The operator's action lands after the pass has read the account's facts, before it applies them.
        const store: KeptWalletFundingFactStore = {
          ...kept.store,
          listHeldFundings: async (accountId) => {
            const held = await kept.store.listHeldFundings(accountId);
            expect(await kept.store.setAside(stuck.id, at())).not.toBeNull();
            return held;
          },
        };

        expect(await applyKeptWalletFundingFacts(crediting, store, { limit: 100, now })).toEqual({
          applied: 1,
          held: 0,
          failed: 0,
        });
        expect(credited).toEqual(["wfp_2:40.00"]);
        expect(kept.held.map((row) => row.fact.eventId)).toEqual([stuck.id]);
      });

      it("records it when a pass that outlived its time removes a fact that was set aside meanwhile", async () => {
        const { kept, stuck, at, now, wait } = await stuckAccount();
        wait(2);
        const crediting = {
          ...fakeWallets(),
          creditPrepaidFunding: vi.fn(async (params: { requestedAmount: string }) => {
            if (params.requestedAmount !== "30.00") return;
            // The wallet command takes longer than a pass is allowed, and the operator acts in that time.
            wait(KEPT_FACT_APPLYING_SECONDS / 60 + 1);
            expect(await kept.store.setAside(stuck.id, at())).not.toBeNull();
          }),
        };

        await applyKeptWalletFundingFacts(crediting, kept.store, { limit: 100, now });
        expect(await kept.store.count()).toBe(0);
        expect(kept.actions.map((action) => [action.action, action.by, action.eventId])).toEqual([
          ["set-aside", "usr_operator", stuck.id],
          ["applied", null, stuck.id],
        ]);
      });

      it("puts the funding's facts back in the order they arrived when the operator returns them", async () => {
        const { kept, wallets, catchUp, deliver, stuck, at } = await stuckAccount();
        await kept.store.setAside(stuck.id, at());
        await catchUp();
        const lost = dispute("lost");
        await deliver(lost);

        expect(await kept.store.returnToWaiting(lost.id, at())).toBe(2);
        expect(kept.held).toEqual([]);
        expect(kept.attempts).toEqual([
          [stuck.id, 0],
          [lost.id, 0],
        ]);
        // Still not creditable, so it fails again and the lost dispute waits behind it.
        expect(await catchUp()).toEqual({ applied: 0, held: 0, failed: 1 });
        expect((await wallets.loadWalletState(SELLER)).prepaidDisputes).toEqual([]);
        expect(await kept.store.returnToWaiting(lost.id, at())).toBe(0);
      });
    });

    describe("what the wallet already shows", () => {
      const withLot = (requestedAmount: string): WalletState => ({
        ...initialWalletState,
        accountId: SELLER,
        currencyCode: "usd",
        prepaidLots: [
          {
            fundingId: "wfp_1",
            requestedAmount,
            feeAmount: "0.89",
            grossAmount: "25.89",
            spentAmount: "0.00",
            refundedAmount: "0.00",
            clawedBackAmount: "0.00",
            capturedAt: OCCURRED_AT,
          },
        ],
      });
      const keptFact = async (event: ReturnType<typeof fact>) => {
        const { deliver, kept } = compose({ enabled: false });
        await deliver(event);
        return kept.facts[0]!;
      };

      it("shows a funding it credited for the same amount, and not one it holds for another amount", async () => {
        const capture = await keptFact(captured());
        expect(walletShowsFact(initialWalletState, capture)).toBe(false);
        expect(walletShowsFact(withLot("25.00"), capture)).toBe(true);
        expect(walletShowsFact(withLot("30.00"), capture)).toBe(false);
      });

      it("shows a paid refund it committed or recorded as an exception, and not one it has not seen", async () => {
        const refund = await keptFact(refunded());
        const reservation = {
          reservationId: "prr_wfp_1_wfr_1",
          fundingId: "wfp_1",
          refundId: "wfr_1",
          amount: "10.00",
          reservedAt: OCCURRED_AT,
        };
        const state = withLot("25.00");
        expect(walletShowsFact(state, refund)).toBe(false);
        expect(
          walletShowsFact(
            { ...state, prepaidRefundReservations: [{ ...reservation, status: "active", settledAt: null }] },
            refund,
          ),
        ).toBe(false);
        expect(
          walletShowsFact(
            { ...state, prepaidRefundReservations: [{ ...reservation, status: "committed", settledAt: OCCURRED_AT }] },
            refund,
          ),
        ).toBe(true);
        expect(
          walletShowsFact(
            {
              ...state,
              prepaidRefundExceptions: [
                {
                  reservationId: "prr_wfp_1_wfr_1",
                  fundingId: "wfp_1",
                  refundId: "wfr_1",
                  amount: "10.00",
                  factId: "fact_refund_1",
                  reason: "reservation-missing",
                  recordedAt: OCCURRED_AT,
                },
              ],
            },
            refund,
          ),
        ).toBe(true);
      });

      it("shows a failed refund it returned to the balance, and not one it only committed", async () => {
        const failure = await keptFact(refundFailed());
        const { wallets, deliver } = compose();
        await deliver(captured());
        await wallets.reservePrepaidRefund(
          { accountId: SELLER, fundingId: "wfp_1", refundId: "wfr_1", amount: "10.00", currencyCode: "usd" },
          { tenantId: "tnt_test" as never, audit: { performedByUserId: "usr_test" as never, forAccountId: SELLER } },
        );
        expect(walletShowsFact(await wallets.loadWalletState(SELLER), failure)).toBe(false);
        await deliver(refunded());
        expect(walletShowsFact(await wallets.loadWalletState(SELLER), failure)).toBe(false);
        await deliver(refundFailed());
        expect(walletShowsFact(await wallets.loadWalletState(SELLER), failure)).toBe(true);
      });

      it("shows a lost dispute it recorded with the same amounts, and not one recorded with others", async () => {
        const lost = await keptFact(dispute("lost"));
        const recorded = {
          disputeId: "dp_1",
          fundingId: "wfp_1",
          disputeAmount: "25.89",
          disputeFeeAmount: "15.00",
          status: "pending" as const,
          recordedAt: OCCURRED_AT,
          appliedAt: null,
        };
        const state = withLot("25.00");
        expect(walletShowsFact(state, lost)).toBe(false);
        expect(walletShowsFact({ ...state, prepaidDisputes: [recorded] }, lost)).toBe(true);
        expect(walletShowsFact({ ...state, prepaidDisputes: [{ ...recorded, disputeFeeAmount: "20.00" }] }, lost)).toBe(
          false,
        );
      });
    });

    it("keeps why a fact could not be applied beside it, from a pass and from an arriving fact", async () => {
      const why = "Added funds have already been credited for a different amount; operator review required.";
      const { deliver, kept, setting, catchUp } = compose({ enabled: false });
      await deliver(captured());
      await deliver(capturedFor(SELLER, "wfp_1", "30.00"));
      setting.enabled = true;
      await catchUp();
      expect(kept.failureReasons).toEqual([why]);

      // A fact that arrives and first meets the failure records the reason too.
      const arrival = compose({ enabled: false });
      await arrival.deliver(captured());
      await arrival.deliver(capturedFor(SELLER, "wfp_1", "30.00"));
      arrival.setting.enabled = true;
      await arrival.deliver(capturedFor(SELLER, "wfp_2", "40.00"));
      expect(arrival.kept.failureReasons).toEqual([why, null]);
    });

    it("reports a failure and goes on to other accounts when the wait cannot be recorded", async () => {
      const { deliver, kept, wallets, setting } = compose({ enabled: false });
      await deliver(captured());
      await deliver(capturedFor(SELLER, "wfp_1", "30.00"));
      await deliver(capturedFor("acc_other", "wfp_3", "5.00"));
      setting.enabled = true;
      const reported: Array<[string, string]> = [];

      expect(
        await applyKeptWalletFundingFacts(
          wallets,
          {
            ...kept.store,
            recordFailure: async () => {
              throw new Error("could not record the wait");
            },
          },
          { limit: 100, onFailure: (accountId, error) => reported.push([accountId, (error as Error).message]) },
        ),
      ).toEqual({ applied: 2, held: 0, failed: 1 });
      expect(reported).toEqual([
        [SELLER, "Added funds have already been credited for a different amount; operator review required."],
        [SELLER, "could not record the wait"],
      ]);
      expect((await wallets.loadWalletState("acc_other" as AccountId)).prepaidBalanceAmount).toBe("5.00");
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
