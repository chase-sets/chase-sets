import { describe, expect, it, vi } from "vitest";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { addMoney } from "../../../support/runtime-support/common";
import {
  decideWalletAdjustment,
  initialWalletAdjustmentState,
  WALLET_ADJUSTMENT_CONTROLS_DEFAULT,
  WalletAdjustmentRefusal,
  type WalletAdjustmentControls,
} from "../domain/wallet-adjustment";
import {
  WALLET_ADJUSTMENT_LIMITS_DEFAULT,
  walletAdjustmentLimitsPolicy,
  type WalletAdjustmentLimitsPolicyValue,
} from "../domain/wallet-adjustment-limits-policy";
import type { WalletAdjustmentId } from "@chase-sets/primitives/typed-ids";
import type { OperatorAccountsPort } from "./operator-accounts";
import { createWalletRuntime } from "./runtime";
import {
  createWalletAdjustmentRuntime,
  deriveWalletAdjustmentId,
  WalletAdjustmentHaltedError,
  WalletAdjustmentLimitExceededError,
  type RequestWalletAdjustmentInput,
} from "./wallet-adjustment-runtime";
import type { WalletAdjustmentRequestCommit } from "./wallet-adjustment-request-commit";

/** Counts from the stored events, as the Postgres commit does in `wallet-adjustment-request-commit.db.test.ts`. */
function commitRequestInMemory(eventStore: EventStore): WalletAdjustmentRequestCommit {
  return async ({ targetAccountId, requestedBy, append, checkLimits }) => {
    const events = await eventStore.readAll();
    const rejected = events.filter((event) => event.eventType === "settlement.wallet-adjustment.rejected");
    const activityOf = (field: string, id: string) => {
      const requests = events.filter(
        (event) =>
          event.eventType === "settlement.wallet-adjustment.requested" &&
          (event.payload as Record<string, unknown>)[field] === id,
      );
      return {
        usedAmount: requests
          .filter((event) => !rejected.some((ended) => ended.streamId === event.streamId))
          .reduce((sum, event) => addMoney(sum, (event.payload as { amount: string }).amount), "0.00"),
        requestedCount: requests.length,
      };
    };
    checkLimits({
      targetAccountActivity: activityOf("targetAccountId", targetAccountId),
      operatorActivity: activityOf("requestedBy", requestedBy),
    });
    return eventStore.appendToStream(append);
  };
}

/** `usr_owner` belongs to the seller's account too, whichever account they are signed in to. */
const operatorAccounts: OperatorAccountsPort = {
  listAccountIdsForUser: async (userId) => (userId === "usr_owner" ? ["acc_platform", "acc_seller"] : ["acc_platform"]),
};

const noopDb = { query: async () => ({ rows: [], rowCount: 0 }) } as never;

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
};

/**
 * Resolves both `wallet-adjustment-controls` and `wallet-adjustment-limits`
 * straight to their compiled defaults unless a test overrides one -- no
 * DB/policy-runtime required. Dispatches by `policyKey` because the runtime
 * resolves two distinct policy documents.
 */
function fakePolicies(controlsOverride?: WalletAdjustmentControls, limitsOverride?: WalletAdjustmentLimitsPolicyValue) {
  return {
    resolvePolicy: async (definition: { policyKey: string }) => {
      if (definition.policyKey === walletAdjustmentLimitsPolicy.policyKey) {
        return { value: limitsOverride ?? WALLET_ADJUSTMENT_LIMITS_DEFAULT } as never;
      }
      return { value: controlsOverride ?? WALLET_ADJUSTMENT_CONTROLS_DEFAULT } as never;
    },
  };
}

function createRuntimes(
  controlsOverride?: WalletAdjustmentControls,
  limitsOverride?: WalletAdjustmentLimitsPolicyValue,
  accounts: OperatorAccountsPort | undefined = operatorAccounts,
) {
  const { eventStore, allEvents } = createInMemoryEventStore();
  const wallets = createWalletRuntime({ eventStore, checkpointStore: {} as never, db: noopDb });
  const adjustments = createWalletAdjustmentRuntime({
    eventStore,
    db: noopDb,
    wallets,
    policies: fakePolicies(controlsOverride, limitsOverride),
    commitRequest: commitRequestInMemory(eventStore),
    operatorAccounts: accounts,
  });

  /** Requests an adjustment as `usr_requester` and answers its id. */
  const request = async (overrides: Partial<RequestWalletAdjustmentInput> = {}) => {
    const requested = await adjustments.request(
      {
        idempotencyKey: "corr",
        targetAccountId: "acc_seller" as never,
        direction: "credit",
        amount: "20.00",
        reasonCode: "goodwill-cash-credit",
        requestedBy: "usr_requester" as never,
        selfBenefiting: false,
        ...overrides,
      },
      context,
    );
    return requested.adjustment_id as WalletAdjustmentId;
  };
  /** One signed-in person approves. */
  const approve = (adjustmentId: string, approvedBy: string, controls?: WalletAdjustmentControls) =>
    adjustments.approve(
      {
        adjustmentId: adjustmentId as WalletAdjustmentId,
        approvedBy: approvedBy as never,
        approverBenefits: false,
        ...(controls ? { controls } : {}),
      },
      context,
    );
  const reverse = (adjustmentId: string, requestedBy = "usr_reverser") =>
    adjustments.reverse(
      { adjustmentId: adjustmentId as WalletAdjustmentId, requestedBy: requestedBy as never, selfBenefiting: false },
      context,
    );
  const available = async () => (await wallets.loadWalletState("acc_seller" as never)).availableBalanceAmount;
  const typesOf = (events: typeof allEvents) => events.map((event) => event.eventType);
  return { eventStore, wallets, adjustments, allEvents, request, approve, reverse, available, typesOf };
}

async function seedAvailable(wallets: ReturnType<typeof createWalletRuntime>, accountId: string, amount: string) {
  await wallets.postEntry(
    {
      accountId: accountId as never,
      ledgerEntryId: `led_seed_${accountId}` as never,
      kind: "sale",
      direction: "credit",
      amount,
      currencyCode: "usd",
      fundsStatus: "available",
      postedAt: "2026-07-01T00:00:00.000Z",
    },
    context,
  );
}

/** An earlier release stored a request on the requester's own account, which nobody could approve. */
async function requestedByEarlierRelease(eventStore: EventStore) {
  const adjustmentId = deriveWalletAdjustmentId("earlier", "acc_seller" as never);
  const events = decideWalletAdjustment(initialWalletAdjustmentState, {
    type: "RequestWalletAdjustment",
    adjustmentId,
    targetAccountId: "acc_seller" as never,
    direction: "credit",
    amount: "20.00",
    currencyCode: "usd" as never,
    reasonCode: "goodwill-cash-credit",
    explanation: null,
    evidenceReferences: [],
    requestedBy: "usr_requester" as never,
    requestedAt: "2026-07-10T00:00:00.000Z",
    selfBenefiting: true,
    reversalOfAdjustmentId: null,
  });
  await eventStore.appendToStream({
    streamId: `settlement.wallet-adjustment-${adjustmentId}`,
    expectedVersion: 0,
    events: events.map(({ type, data }) => ({ eventType: type, payload: data })),
    context,
  });
  return adjustmentId;
}

describe("a person who belongs to the wallet's account", () => {
  const unreadable: OperatorAccountsPort = {
    listAccountIdsForUser: async () => {
      throw new Error("Memberships cannot be read completely.");
    },
  };

  it("can't request, approve or ask to reverse an adjustment, whichever account they are signed in to", async () => {
    const { allEvents, request, approve, reverse, available } = createRuntimes();
    await expect(request({ requestedBy: "usr_owner" as never })).rejects.toMatchObject({
      code: "self_benefiting_blocked",
    });
    await expect(request({ selfBenefiting: true })).rejects.toMatchObject({ code: "self_benefiting_blocked" });
    expect(allEvents).toEqual([]);

    const adjustmentId = await request();
    await expect(approve(adjustmentId, "usr_owner")).rejects.toMatchObject({ code: "approver_account_blocked" });
    expect(allEvents).toHaveLength(1);
    await approve(adjustmentId, "usr_approver");
    const posted = allEvents.length;
    await expect(reverse(adjustmentId, "usr_owner")).rejects.toMatchObject({ code: "self_benefiting_blocked" });
    expect(allEvents).toHaveLength(posted);
    expect(await available()).toBe("20.00");
  });

  it("can't reject another person's request", async () => {
    const { adjustments, allEvents, request } = createRuntimes();
    const adjustmentId = await request({ direction: "debit", reasonCode: "fee-correction" });
    const reject = (rejectedBy: string) =>
      adjustments.reject({ adjustmentId, rejectedBy: rejectedBy as never }, context);

    await expect(reject("usr_owner")).rejects.toMatchObject({
      code: "approver_account_blocked",
      message: "You can't reject a Wallet Adjustment on your own account.",
    });
    expect(allEvents).toHaveLength(1);
    expect((await reject("usr_approver")).status).toBe("rejected");
    // A rejection that is already recorded still answers, whoever asks again.
    expect((await reject("usr_owner")).rejected_by).toBe("usr_approver");
    expect(allEvents).toHaveLength(2);
  });

  it("can't be the second of two approvers", async () => {
    const { request, approve, available } = createRuntimes();
    const adjustmentId = await request({ amount: "500.00" });
    expect((await approve(adjustmentId, "usr_approver")).status).toBe("requested");
    await expect(approve(adjustmentId, "usr_owner")).rejects.toMatchObject({ code: "approver_account_blocked" });
    expect(await available()).toBe("0.00");
    expect((await approve(adjustmentId, "usr_second")).status).toBe("posted");
  });

  it.each([
    ["cannot be read", unreadable],
    ["are answered as none", { listAccountIdsForUser: async () => [] }],
    ["are not connected", undefined],
  ] as const)("changes nothing and can be tried again while the person's accounts %s", async (_, port) => {
    const answers: { current: OperatorAccountsPort | undefined } = { current: operatorAccounts };
    const accounts = {
      listAccountIdsForUser: async (userId: string) => {
        if (!answers.current) throw new Error("not connected");
        return answers.current.listAccountIdsForUser(userId);
      },
    };
    const { eventStore, wallets, adjustments, allEvents, request, approve, reverse } = createRuntimes(
      undefined,
      undefined,
      accounts,
    );
    const adjustmentId = await request();
    const unavailable = { code: "operator_accounts_unavailable", name: "WalletAdjustmentUnavailableError" };

    answers.current = port;
    await expect(approve(adjustmentId, "usr_approver")).rejects.toMatchObject(unavailable);
    await expect(request({ idempotencyKey: "corr-other" })).rejects.toMatchObject(unavailable);
    await expect(
      adjustments.reject({ adjustmentId, rejectedBy: "usr_approver" as never }, context),
    ).rejects.toMatchObject(unavailable);
    expect(allEvents).toHaveLength(1);
    // A request and an approval that were already recorded still answer.
    expect(await request()).toBe(adjustmentId);

    answers.current = operatorAccounts;
    await approve(adjustmentId, "usr_approver");
    const posted = allEvents.length;
    answers.current = port;
    expect((await approve(adjustmentId, "usr_approver")).status).toBe("posted");
    await expect(reverse(adjustmentId)).rejects.toMatchObject(unavailable);
    expect(allEvents).toHaveLength(posted);

    if (port) return;
    const unbound = createWalletAdjustmentRuntime({
      eventStore,
      db: noopDb,
      wallets,
      policies: fakePolicies(),
      commitRequest: commitRequestInMemory(eventStore),
    });
    await expect(
      unbound.reverse({ adjustmentId, requestedBy: "usr_reverser" as never, selfBenefiting: false }, context),
    ).rejects.toMatchObject(unavailable);
  });
});

describe("wallet adjustment runtime", () => {
  it("posts a credit with one person's approval, storing the entry and the approval together", async () => {
    const { wallets, eventStore, allEvents, request, approve, available, typesOf } = createRuntimes();
    await seedAvailable(wallets, "acc_seller", "10.00");
    const adjustmentId = await request({ amount: "40.00" });
    const before = allEvents.length;
    const appendToStreams = vi.spyOn(eventStore, "appendToStreams");

    const posted = await approve(adjustmentId, "usr_approver");
    expect(posted).toMatchObject({
      status: "posted",
      approved_by: "usr_approver",
      elevation_required: false,
      elevation_approved_by: null,
      available_balance_before: "10.00",
      available_balance_after: "50.00",
    });
    expect(await available()).toBe("50.00");
    expect(appendToStreams).toHaveBeenCalledOnce();
    expect(typesOf(allEvents.slice(before))).toEqual([
      "settlement.wallet.ledger-entry-posted",
      "settlement.wallet-adjustment.approved",
      "settlement.wallet-adjustment.posted",
    ]);
  });

  it("opens the wallet of an account that has none in the same commit", async () => {
    const { allEvents, request, approve, available, typesOf } = createRuntimes();
    await approve(await request(), "usr_approver");
    expect(typesOf(allEvents)).toContain("settlement.wallet.opened");
    expect(await available()).toBe("20.00");
  });

  it("stores nothing when the combined commit fails", async () => {
    const { wallets, eventStore, allEvents, request, approve, available } = createRuntimes();
    await seedAvailable(wallets, "acc_seller", "10.00");
    const adjustmentId = await request();
    const before = allEvents.length;
    vi.spyOn(eventStore, "appendToStreams").mockRejectedValueOnce(new Error("connection lost"));

    await expect(approve(adjustmentId, "usr_approver")).rejects.toThrow("connection lost");
    expect(allEvents).toHaveLength(before);
    expect(await available()).toBe("10.00");
    expect((await approve(adjustmentId, "usr_approver")).status).toBe("posted");
    expect(await available()).toBe("30.00");
  });

  it("posts one entry when an approval is sent again", async () => {
    const { allEvents, request, approve, available } = createRuntimes();
    const adjustmentId = await request();
    await approve(adjustmentId, "usr_approver");
    const before = allEvents.length;

    expect((await approve(adjustmentId, "usr_other")).approved_by).toBe("usr_approver");
    expect(allEvents).toHaveLength(before);
    expect(await available()).toBe("20.00");
  });

  it("derives distinct adjustment ids for the same idempotency key across accounts", () => {
    const first = deriveWalletAdjustmentId("corr-shared", "acc_one" as never);
    const second = deriveWalletAdjustmentId("corr-shared", "acc_two" as never);
    expect(first).not.toBe(second);
  });

  it("posts a debit that fits within available balance with one approval", async () => {
    const { wallets, request, approve, available } = createRuntimes();
    await seedAvailable(wallets, "acc_seller", "25.00");
    const adjustmentId = await request({ direction: "debit", amount: "10.00", reasonCode: "fee-correction" });
    expect((await approve(adjustmentId, "usr_approver")).status).toBe("posted");
    expect(await available()).toBe("15.00");
  });

  it("moves no money until a second person approves a debit that makes the balance negative", async () => {
    const { wallets, allEvents, request, approve, available, typesOf } = createRuntimes();
    await seedAvailable(wallets, "acc_seller", "25.00");
    const adjustmentId = await request({ direction: "debit", amount: "30.00", reasonCode: "fraud-recovery" });

    const first = await approve(adjustmentId, "usr_approver");
    expect(first).toMatchObject({
      status: "requested",
      approved_by: "usr_approver",
      elevation_required: true,
      elevation_reasons: ["negative-balance"],
      elevation_approved_by: null,
    });
    expect(await available()).toBe("25.00");
    const afterFirst = allEvents.length;

    // The first approver again, and the requester, add nothing.
    expect(await approve(adjustmentId, "usr_approver")).toEqual(first);
    await expect(approve(adjustmentId, "usr_requester")).rejects.toThrow(/cannot be approved by its requester/);
    expect(allEvents).toHaveLength(afterFirst);

    const posted = await approve(adjustmentId, "usr_second");
    expect(posted).toMatchObject({
      status: "posted",
      approved_by: "usr_approver",
      elevation_approved_by: "usr_second",
      creates_or_increases_negative_balance: true,
    });
    expect(typesOf(allEvents.slice(afterFirst))).toEqual([
      "settlement.wallet.ledger-entry-posted",
      "settlement.wallet.negative-balance-entered",
      "settlement.wallet-adjustment.approved",
      "settlement.wallet-adjustment.posted",
    ]);
    const wallet = await wallets.loadWalletState("acc_seller" as never);
    expect(wallet.availableBalanceAmount).toBe("-5.00");
    expect(wallet.negativeBalanceStatus).toBe("negative");
  });

  it("decides again when the wallet changes while an approval is stored", async () => {
    const { wallets, eventStore, request, approve, available } = createRuntimes();
    await seedAvailable(wallets, "acc_seller", "25.00");
    const adjustmentId = await request({ direction: "debit", amount: "20.00", reasonCode: "fee-correction" });
    const appendToStreams = eventStore.appendToStreams!;
    vi.spyOn(eventStore, "appendToStreams").mockImplementationOnce(async (inputs) => {
      await wallets.postEntry(
        {
          accountId: "acc_seller" as never,
          ledgerEntryId: "led_payout" as never,
          kind: "payout",
          direction: "debit",
          amount: "10.00",
        },
        context,
      );
      return appendToStreams(inputs);
    });

    // 15.00 is left, so the debit now needs a second person.
    expect(await approve(adjustmentId, "usr_approver")).toMatchObject({
      status: "requested",
      elevation_reasons: ["negative-balance"],
    });
    expect(await available()).toBe("15.00");
  });

  it("counts two people who approve at the same moment as the two approvals", async () => {
    const { request, approve, available } = createRuntimes();
    const adjustmentId = await request({ amount: "500.00" });
    const results = await Promise.all([approve(adjustmentId, "usr_one"), approve(adjustmentId, "usr_two")]);
    expect(results.map((result) => result.status).sort()).toEqual(["posted", "requested"]);
    expect(await available()).toBe("500.00");
  });

  it.each([
    {
      code: "self_benefiting_blocked",
      message: "A self-benefiting Wallet Adjustment is blocked outright and cannot be approved.",
      selfBenefiting: true,
      approverBenefits: false,
    },
    {
      code: "approver_account_blocked",
      message: "You can't approve a Wallet Adjustment on your own account.",
      selfBenefiting: false,
      approverBenefits: true,
    },
  ] as const)("refuses an approval with the coded $code refusal and changes nothing", async (refusal) => {
    const { wallets, eventStore, adjustments, allEvents, request, available } = createRuntimes();
    await seedAvailable(wallets, "acc_seller", "25.00");
    const adjustmentId = refusal.selfBenefiting ? await requestedByEarlierRelease(eventStore) : await request();
    const eventsBefore = [...allEvents];

    const refused = adjustments.approve(
      { adjustmentId, approvedBy: "usr_approver" as never, approverBenefits: refusal.approverBenefits },
      context,
    );
    await expect(refused).rejects.toBeInstanceOf(WalletAdjustmentRefusal);
    await expect(refused).rejects.toMatchObject({ code: refusal.code, message: refusal.message });
    expect(allEvents).toEqual(eventsBefore);
    expect(await available()).toBe("25.00");
  });

  describe("facts stored by an earlier release", () => {
    const approvedByBody = (adjustmentId: string) => ({
      eventType: "settlement.wallet-adjustment.approved",
      payload: {
        adjustmentId,
        approvedBy: "usr_approver",
        approvedAt: "2026-07-10T01:00:00.000Z",
        controls: WALLET_ADJUSTMENT_CONTROLS_DEFAULT,
        elevationRequired: true,
        elevationReasons: ["high-value"],
        elevationApprovedBy: "usr_named",
        createsOrIncreasesNegativeBalance: false,
        reversalAfterFundsSettled: false,
      },
    });

    it("finishes an adjustment that was approved and not posted, with a person who may approve it", async () => {
      const { eventStore, request, approve, available } = createRuntimes();
      const adjustmentId = await request({ amount: "500.00" });
      const streamId = `settlement.wallet-adjustment-${adjustmentId}`;
      await eventStore.appendToStream({
        streamId,
        expectedVersion: 1,
        context,
        events: [approvedByBody(adjustmentId)],
      });

      await expect(approve(adjustmentId, "usr_requester")).rejects.toThrow(/cannot be approved by its requester/);
      expect(await approve(adjustmentId, "usr_other")).toMatchObject({
        status: "posted",
        approved_by: "usr_approver",
        elevation_approved_by: "usr_named",
      });
      expect(await available()).toBe("500.00");
    });

    it("finishes an adjustment whose entry was posted before its own record", async () => {
      const { eventStore, wallets, request, approve, available } = createRuntimes();
      const adjustmentId = await request({ amount: "500.00" });
      await eventStore.appendToStream({
        streamId: `settlement.wallet-adjustment-${adjustmentId}`,
        expectedVersion: 1,
        context,
        events: [approvedByBody(adjustmentId)],
      });
      const { posted_ledger_entry_id: ledgerEntryId } = await approveElsewhere(adjustmentId);
      await wallets.postEntry(
        {
          accountId: "acc_seller" as never,
          ledgerEntryId: ledgerEntryId as never,
          kind: "adjustment",
          direction: "credit",
          amount: "500.00",
        },
        context,
      );

      expect(await approve(adjustmentId, "usr_other")).toMatchObject({
        status: "posted",
        posted_ledger_entry_id: ledgerEntryId,
        available_balance_before: "0.00",
        available_balance_after: "500.00",
      });
      expect(await available()).toBe("500.00");
    });

    /** The same adjustment posted in another store, which says what its ledger entry is called. */
    async function approveElsewhere(adjustmentId: string) {
      const { request, approve } = createRuntimes();
      expect(await request({ amount: "500.00" })).toBe(adjustmentId);
      await approve(adjustmentId, "usr_one");
      return approve(adjustmentId, "usr_two");
    }
  });

  describe("reversal", () => {
    async function posted() {
      const runtimes = createRuntimes();
      const adjustmentId = await runtimes.request();
      await runtimes.approve(adjustmentId, "usr_approver");
      return { ...runtimes, adjustmentId };
    }

    it("only asks for the linked opposite adjustment, which two other people approve", async () => {
      const { allEvents, adjustmentId, approve, reverse, available, typesOf, adjustments } = await posted();

      const asked = await reverse(adjustmentId);
      expect(asked.original.status).toBe("posted");
      expect(asked.reversal).toMatchObject({
        status: "requested",
        direction: "debit",
        amount: "20.00",
        requested_by: "usr_reverser",
        reversal_of_adjustment_id: adjustmentId,
      });
      expect(await available()).toBe("20.00");

      const reversalId = asked.reversal.adjustment_id;
      await expect(approve(reversalId, "usr_reverser")).rejects.toThrow(/cannot be approved by its requester/);
      const first = await approve(reversalId, "usr_approver");
      expect(first).toMatchObject({ status: "requested", elevation_reasons: ["reversal-after-settlement"] });
      expect(await available()).toBe("20.00");
      const before = allEvents.length;

      expect(await approve(reversalId, "usr_second")).toMatchObject({
        status: "posted",
        approved_by: "usr_approver",
        elevation_approved_by: "usr_second",
      });
      expect(await available()).toBe("0.00");
      expect(typesOf(allEvents.slice(before))).toEqual([
        "settlement.wallet.ledger-entry-posted",
        "settlement.wallet-adjustment.approved",
        "settlement.wallet-adjustment.posted",
        "settlement.wallet-adjustment.reversed",
      ]);

      const after = await reverse(adjustmentId, "usr_other");
      expect(after.original).toMatchObject({ status: "reversed", reversed_by_adjustment_id: reversalId });
      expect(after.reversal).toMatchObject({ adjustment_id: reversalId, status: "posted" });
      expect(adjustments.deriveAdjustmentId(`${adjustmentId}:reversal`, "acc_seller" as never)).toBe(reversalId);
    });

    it("answers with the open request when anyone asks again", async () => {
      const { allEvents, adjustmentId, reverse } = await posted();
      const first = await reverse(adjustmentId);
      const before = allEvents.length;
      const second = await reverse(adjustmentId, "usr_other");
      expect(second.reversal).toEqual(first.reversal);
      expect(allEvents).toHaveLength(before);
    });

    it("can be asked for again after it was rejected", async () => {
      const { adjustmentId, adjustments, approve, reverse, available } = await posted();
      const first = (await reverse(adjustmentId)).reversal;
      await adjustments.reject(
        { adjustmentId: first.adjustment_id as WalletAdjustmentId, rejectedBy: "usr_approver" as never },
        context,
      );
      const second = (await reverse(adjustmentId)).reversal;
      expect(second).toMatchObject({ status: "requested", reversal_of_adjustment_id: adjustmentId });
      expect(second.adjustment_id).not.toBe(first.adjustment_id);
      await approve(second.adjustment_id, "usr_approver");
      await approve(second.adjustment_id, "usr_second");
      expect(await available()).toBe("0.00");
      expect((await reverse(adjustmentId)).original.reversed_by_adjustment_id).toBe(second.adjustment_id);
    });

    it("can't be asked for by a person whose own account it is, or before the adjustment is posted", async () => {
      const { allEvents, adjustmentId, adjustments, request, reverse } = await posted();
      const open = await request({ idempotencyKey: "corr-open" });
      const before = allEvents.length;
      await expect(
        adjustments.reverse({ adjustmentId, requestedBy: "usr_reverser" as never, selfBenefiting: true }, context),
      ).rejects.toMatchObject({ code: "self_benefiting_blocked" });
      await expect(reverse(open)).rejects.toThrow(/Only a posted Wallet Adjustment can be reversed/);
      expect(allEvents).toHaveLength(before);
    });
  });

  describe("live wallet-adjustment-controls policy resolution", () => {
    const revisedControls: WalletAdjustmentControls = {
      highValueCreditThresholdAmount: "20.00",
      highValueDebitThresholdAmount: "20.00",
      recentAuthMaxAgeMinutes: 5,
    };

    it("resolveControls surfaces the currently-resolved policy, not a second hardcoded copy", async () => {
      const { adjustments } = createRuntimes(revisedControls);
      expect(await adjustments.resolveControls()).toEqual(revisedControls);
    });

    it("preview resolves the live policy's high-value threshold when no override is supplied", async () => {
      const { adjustments } = createRuntimes(revisedControls);

      const preview = await adjustments.preview({
        targetAccountId: "acc_seller" as never,
        direction: "credit",
        amount: "20.00",
        reasonCode: "goodwill-cash-credit",
        selfBenefiting: false,
      });
      expect(preview.high_value).toBe(true);
      expect(preview.controls.high_value_credit_threshold_amount).toBe("20.00");
      expect(preview.controls.recent_auth_max_age_minutes).toBe(5);
    });

    it("asks two people at the live policy's lower high-value threshold", async () => {
      const { request, approve } = createRuntimes(revisedControls);
      // 25.00 is below the ADR's compiled default (500.00) and above the revised 20.00.
      const adjustmentId = await request({ amount: "25.00" });
      expect(await approve(adjustmentId, "usr_approver")).toMatchObject({
        status: "requested",
        elevation_reasons: ["high-value"],
      });
      const posted = await approve(adjustmentId, "usr_second");
      expect(posted.status).toBe("posted");
      expect(posted.high_value_credit_threshold_amount).toBe("20.00");
      expect(posted.recent_auth_max_age_minutes).toBe(5);
    });

    it("an explicit controls override still wins over the live-resolved policy", async () => {
      const { request, approve } = createRuntimes(revisedControls);
      const adjustmentId = await request({ amount: "25.00" });
      const posted = await approve(adjustmentId, "usr_approver", WALLET_ADJUSTMENT_CONTROLS_DEFAULT);
      expect(posted.status).toBe("posted");
      expect(posted.high_value_credit_threshold_amount).toBe("500.00");
    });
  });

  describe("money-operations kill switch (settlement.wallet-adjustment-limits, haltNewActions)", () => {
    it("blocks a brand new request while halted", async () => {
      const { adjustments } = createRuntimes(undefined, { ...WALLET_ADJUSTMENT_LIMITS_DEFAULT, haltNewActions: true });
      await expect(
        adjustments.request(
          {
            idempotencyKey: "corr-halt-1",
            targetAccountId: "acc_seller" as never,
            direction: "credit",
            amount: "10.00",
            reasonCode: "goodwill-cash-credit",
            requestedBy: "usr_requester" as never,
            selfBenefiting: false,
          },
          context,
        ),
      ).rejects.toThrow(WalletAdjustmentHaltedError);
    });

    it("blocks a brand new approval decision while halted, even for a request made before the halt", async () => {
      const { eventStore } = createInMemoryEventStore();
      const wallets = createWalletRuntime({ eventStore, checkpointStore: {} as never, db: noopDb });
      await seedAvailable(wallets, "acc_seller", "10.00");

      const beforeHalt = createWalletAdjustmentRuntime({
        eventStore,
        db: noopDb,
        wallets,
        policies: fakePolicies(undefined, WALLET_ADJUSTMENT_LIMITS_DEFAULT),
        commitRequest: commitRequestInMemory(eventStore),
        operatorAccounts,
      });
      const requested = await beforeHalt.request(
        {
          idempotencyKey: "corr-halt-2",
          targetAccountId: "acc_seller" as never,
          direction: "credit",
          amount: "10.00",
          reasonCode: "goodwill-cash-credit",
          requestedBy: "usr_requester" as never,
          selfBenefiting: false,
        },
        context,
      );

      // Engage the kill switch only now, after the request was already
      // recorded, and confirm the approval decision on that pre-existing
      // request is still blocked -- sharing the same event store/stream.
      const afterHalt = createWalletAdjustmentRuntime({
        eventStore,
        db: noopDb,
        wallets,
        policies: fakePolicies(undefined, { ...WALLET_ADJUSTMENT_LIMITS_DEFAULT, haltNewActions: true }),
        commitRequest: commitRequestInMemory(eventStore),
        operatorAccounts,
      });
      await expect(
        afterHalt.approve(
          {
            adjustmentId: requested.adjustment_id as never,
            approvedBy: "usr_approver" as never,
            approverBenefits: false,
          },
          context,
        ),
      ).rejects.toThrow(WalletAdjustmentHaltedError);
    });

    it("still resolves the live halted policy value through resolveLimits", async () => {
      const halted = { ...WALLET_ADJUSTMENT_LIMITS_DEFAULT, haltNewActions: true };
      const { adjustments } = createRuntimes(undefined, halted);
      expect(await adjustments.resolveLimits()).toEqual(halted);
    });

    it("still allows reject while halted -- safe recovery, no money movement", async () => {
      const { eventStore } = createInMemoryEventStore();
      const wallets = createWalletRuntime({ eventStore, checkpointStore: {} as never, db: noopDb });

      const beforeHalt = createWalletAdjustmentRuntime({
        eventStore,
        db: noopDb,
        wallets,
        policies: fakePolicies(undefined, WALLET_ADJUSTMENT_LIMITS_DEFAULT),
        commitRequest: commitRequestInMemory(eventStore),
        operatorAccounts,
      });
      const requested = await beforeHalt.request(
        {
          idempotencyKey: "corr-halt-reject",
          targetAccountId: "acc_seller" as never,
          direction: "credit",
          amount: "10.00",
          reasonCode: "goodwill-cash-credit",
          requestedBy: "usr_requester" as never,
          selfBenefiting: false,
        },
        context,
      );

      const afterHalt = createWalletAdjustmentRuntime({
        eventStore,
        db: noopDb,
        wallets,
        policies: fakePolicies(undefined, { ...WALLET_ADJUSTMENT_LIMITS_DEFAULT, haltNewActions: true }),
        commitRequest: commitRequestInMemory(eventStore),
        operatorAccounts,
      });
      const rejected = await afterHalt.reject(
        { adjustmentId: requested.adjustment_id as never, rejectedBy: "usr_approver" as never },
        context,
      );
      expect(rejected.status).toBe("rejected");
    });

    it("defaults to normal operation (not halted) when no policy override is supplied", async () => {
      const { wallets, adjustments } = createRuntimes();
      await seedAvailable(wallets, "acc_seller", "10.00");
      const requested = await adjustments.request(
        {
          idempotencyKey: "corr-halt-default",
          targetAccountId: "acc_seller" as never,
          direction: "credit",
          amount: "10.00",
          reasonCode: "goodwill-cash-credit",
          requestedBy: "usr_requester" as never,
          selfBenefiting: false,
        },
        context,
      );
      expect(requested.status).toBe("requested");
    });
  });

  describe("settlement.wallet-adjustment-limits volume ceilings", () => {
    it("rejects a request exceeding the per-adjustment maximum", async () => {
      const limits = { ...WALLET_ADJUSTMENT_LIMITS_DEFAULT, perAdjustmentMaxAmount: "100.00" };
      const { adjustments } = createRuntimes(undefined, limits);
      await expect(
        adjustments.request(
          {
            idempotencyKey: "corr-limit-1",
            targetAccountId: "acc_seller" as never,
            direction: "credit",
            amount: "100.01",
            reasonCode: "goodwill-cash-credit",
            requestedBy: "usr_requester" as never,
            selfBenefiting: false,
          },
          context,
        ),
      ).rejects.toThrow(WalletAdjustmentLimitExceededError);
    });

    it("counts a request that is still open, and frees its amount when it is rejected", async () => {
      const limits = { ...WALLET_ADJUSTMENT_LIMITS_DEFAULT, perAccountWindowMaxAmount: "100.00" };
      const { adjustments, allEvents, request } = createRuntimes(undefined, limits);
      const first = await request({ idempotencyKey: "corr-open-1", amount: "60.00" });
      const before = allEvents.length;
      await expect(request({ idempotencyKey: "corr-open-2", amount: "60.00" })).rejects.toThrow(
        WalletAdjustmentLimitExceededError,
      );
      expect(allEvents).toHaveLength(before);

      await adjustments.reject({ adjustmentId: first, rejectedBy: "usr_approver" as never }, context);
      await expect(request({ idempotencyKey: "corr-open-2", amount: "60.00" })).resolves.toMatch(/^wad_/);
    });

    it("answers the same request sent twice at once with one adjustment, even at the limit", async () => {
      const limits = { ...WALLET_ADJUSTMENT_LIMITS_DEFAULT, perAccountWindowMaxCount: 1 };
      const { allEvents, request, typesOf } = createRuntimes(undefined, limits);
      const [first, second] = await Promise.all([request(), request()]);
      expect(second).toBe(first);
      expect(typesOf(allEvents)).toEqual(["settlement.wallet-adjustment.requested"]);
    });

    it("exposes every violated limit on the thrown error", async () => {
      const limits = { ...WALLET_ADJUSTMENT_LIMITS_DEFAULT, perAdjustmentMaxAmount: "1.00" };
      const { adjustments } = createRuntimes(undefined, limits);
      try {
        await adjustments.request(
          {
            idempotencyKey: "corr-limit-2",
            targetAccountId: "acc_seller" as never,
            direction: "credit",
            amount: "2.00",
            reasonCode: "goodwill-cash-credit",
            requestedBy: "usr_requester" as never,
            selfBenefiting: false,
          },
          context,
        );
        expect.unreachable("expected WalletAdjustmentLimitExceededError to be thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(WalletAdjustmentLimitExceededError);
        const violations = (error as InstanceType<typeof WalletAdjustmentLimitExceededError>).violations;
        expect(violations.map((v) => v.code)).toContain("per-adjustment-max-amount");
      }
    });

    it("allows an idempotent retry of an already-recorded request even when it would now exceed a since-tightened limit", async () => {
      const { eventStore } = createInMemoryEventStore();
      const wallets = createWalletRuntime({ eventStore, checkpointStore: {} as never, db: noopDb });
      await seedAvailable(wallets, "acc_seller", "10.00");

      const permissive = createWalletAdjustmentRuntime({
        eventStore,
        db: noopDb,
        wallets,
        policies: fakePolicies(undefined, WALLET_ADJUSTMENT_LIMITS_DEFAULT),
        commitRequest: commitRequestInMemory(eventStore),
        operatorAccounts,
      });
      const first = await permissive.request(
        {
          idempotencyKey: "corr-limit-retry",
          targetAccountId: "acc_seller" as never,
          direction: "credit",
          amount: "500.00",
          reasonCode: "goodwill-cash-credit",
          requestedBy: "usr_requester" as never,
          selfBenefiting: false,
        },
        context,
      );

      // A second runtime instance now resolving a much tighter policy, but
      // sharing the same event store/stream, replays the identical request.
      const tightened = createWalletAdjustmentRuntime({
        eventStore,
        db: noopDb,
        wallets,
        policies: fakePolicies(undefined, { ...WALLET_ADJUSTMENT_LIMITS_DEFAULT, perAdjustmentMaxAmount: "1.00" }),
        commitRequest: commitRequestInMemory(eventStore),
        operatorAccounts,
      });
      const retry = await tightened.request(
        {
          idempotencyKey: "corr-limit-retry",
          targetAccountId: "acc_seller" as never,
          direction: "credit",
          amount: "500.00",
          reasonCode: "goodwill-cash-credit",
          requestedBy: "usr_requester" as never,
          selfBenefiting: false,
        },
        context,
      );
      expect(retry.adjustment_id).toBe(first.adjustment_id);
    });
  });
});
