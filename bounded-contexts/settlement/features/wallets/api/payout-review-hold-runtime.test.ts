import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { isCommitOutcomeUnknown } from "@chase-sets/platform-runtime/commit-outcome";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import { payoutReviewHoldStreamId } from "../domain/payout-review-hold";
import type { OperatorAccountsPort } from "./operator-accounts";
import { createPayoutReviewHoldRuntime } from "./payout-review-hold-runtime";

const accountId = "acc_synthetic_seller" as never;
const streamId = payoutReviewHoldStreamId(accountId);
const operatorContext: EventStoreContext = {
  tenantId: "tnt_synthetic" as never,
  audit: { performedByUserId: "usr_synthetic_operator" as never, forAccountId: "acc_synthetic_operator" as never },
};
const otherOperatorContext: EventStoreContext = {
  ...operatorContext,
  audit: {
    performedByUserId: "usr_synthetic_other_operator" as never,
    forAccountId: "acc_synthetic_operator" as never,
  },
};

const operatorAccounts: OperatorAccountsPort = {
  listAccountIdsForUser: async (userId) =>
    userId === "usr_synthetic_owner" ? ["acc_synthetic_operator", accountId] : ["acc_synthetic_operator"],
};

/** Lets a second operator commit to the hold stream between the command's load and its append. */
function storeWithConcurrentWriter(concurrent: "placed" | "released") {
  const store = createInMemoryEventStore();
  let pending = true;
  const appendToStream = vi.fn(async (input: Parameters<typeof store.eventStore.appendToStream>[0]) => {
    if (pending && input.streamId === streamId) {
      pending = false;
      await store.eventStore.appendToStream({
        streamId,
        expectedVersion: "any",
        events: [
          {
            eventType: `settlement.payout-review-hold.${concurrent}`,
            payload: {
              factSchemaVersion: 1,
              accountId,
              reason: "Concurrent operator decision",
              source: "operator",
              sourceReference: null,
            },
          },
        ],
        context: otherOperatorContext,
      });
    }
    return store.eventStore.appendToStream(input);
  });
  return { store, eventStore: { ...store.eventStore, appendToStream }, appendToStream };
}

describe("payout review hold runtime", () => {
  it("re-decides a version conflict against the reloaded hold stream", async () => {
    const placeRace = storeWithConcurrentWriter("placed");
    const placeRuntime = createPayoutReviewHoldRuntime({ eventStore: placeRace.eventStore, operatorAccounts });
    await expect(
      placeRuntime.place({ accountId, reason: "Operator review", source: "operator" }, operatorContext),
    ).resolves.toEqual({ outcome: "noop", version: 1 });
    expect(placeRace.store.readAllEvents().map((event) => event.performedByUserId)).toEqual([
      "usr_synthetic_other_operator",
    ]);

    // An empty-stream release loses the race to a placement; re-deciding releases that hold
    // instead of appending the tombstone it originally decided on.
    const releaseRace = storeWithConcurrentWriter("placed");
    const releaseRuntime = createPayoutReviewHoldRuntime({ eventStore: releaseRace.eventStore, operatorAccounts });
    await expect(
      releaseRuntime.release({ accountId, reason: "Operator release", source: "operator" }, operatorContext),
    ).resolves.toEqual({ outcome: "released", version: 2 });
    expect(releaseRace.appendToStream).toHaveBeenCalledTimes(2);
    expect(
      releaseRace.store
        .readAllEvents()
        .map((event) => [event.eventType, event.streamVersion, event.payload.reason, event.performedByUserId]),
    ).toEqual([
      ["settlement.payout-review-hold.placed", 1, "Concurrent operator decision", "usr_synthetic_other_operator"],
      ["settlement.payout-review-hold.released", 2, "Operator release", "usr_synthetic_operator"],
    ]);
  });

  const command = { accountId, reason: "Operator review" };

  it.each([
    ["place", "release"],
    ["release", "place"],
  ] as const)("leaves a later decision alone when nobody knows if a %s was stored", async (first, later) => {
    const store = createInMemoryEventStore();
    const direct = createPayoutReviewHoldRuntime({ eventStore: store.eventStore, operatorAccounts });
    const asked = { ...command, source: "operator" as const };
    await direct[later](asked, otherOperatorContext);
    const runtime = createPayoutReviewHoldRuntime({
      eventStore: {
        ...store.eventStore,
        appendToStream: async (input) => {
          await store.eventStore.appendToStream(input);
          // Another operator decides before the first one learns anything.
          await direct[later](asked, otherOperatorContext);
          throw await lostCommitAnswer();
        },
      },
      operatorAccounts,
    });

    const outcome = await runtime[first](asked, operatorContext).catch((error: unknown) => error);

    expect(isCommitOutcomeUnknown(outcome)).toBe(true);
    expect(store.readAllEvents()).toHaveLength(3);
    expect((await direct.get(accountId)).active).toBe(later === "place");
  });

  const alert = {
    ...command,
    source: "risk-alert" as const,
    sourceReference: "alert_synthetic",
    actorPermissions: ["payout-review-holds.manage"],
  };

  it("refuses a person who belongs to the account, whichever account they are signed in to", async () => {
    const store = createInMemoryEventStore();
    const runtime = createPayoutReviewHoldRuntime({ eventStore: store.eventStore, operatorAccounts });
    const as = (performedByUserId: string, forAccountId: string): EventStoreContext => ({
      ...operatorContext,
      audit: { performedByUserId: performedByUserId as never, forAccountId: forAccountId as never },
    });
    const own = { name: "OperatorAccountRefusal", reason: "own-account" };
    for (const context of [
      as("usr_synthetic_owner", "acc_synthetic_operator"),
      as("usr_synthetic_operator", accountId),
    ]) {
      await expect(runtime.place({ ...command, source: "operator" }, context)).rejects.toMatchObject(own);
      await expect(runtime.place(alert, context)).rejects.toMatchObject(own);
      await expect(runtime.release({ ...command, source: "operator" }, context)).rejects.toMatchObject(own);
    }
    expect(store.readAllEvents()).toEqual([]);
  });

  it("decides about the account that the hold's stream is named after, however the id was written", async () => {
    const store = createInMemoryEventStore();
    const runtime = createPayoutReviewHoldRuntime({ eventStore: store.eventStore, operatorAccounts });
    const owner: EventStoreContext = {
      ...operatorContext,
      audit: { ...operatorContext.audit, performedByUserId: "usr_synthetic_owner" as never },
    };
    for (const written of [` ${accountId}`, `${accountId}\n`]) {
      const spaced = { ...command, accountId: written as never, source: "operator" as const };
      await expect(runtime.place(spaced, owner)).rejects.toMatchObject({ reason: "own-account" });
      await expect(runtime.release(spaced, owner)).rejects.toMatchObject({ reason: "own-account" });
      expect(store.readAllEvents()).toEqual([]);
    }
    const spaced = { ...command, accountId: ` ${accountId}` as never, source: "operator" as const };
    await expect(runtime.place(spaced, operatorContext)).resolves.toEqual({ outcome: "placed", version: 1 });
    await expect(runtime.release(spaced, operatorContext)).resolves.toEqual({ outcome: "released", version: 2 });
  });

  it.each([
    ["cannot be read", { listAccountIdsForUser: async () => Promise.reject(new Error("rebuilding")) }],
    ["leave out the one they are signed in to", { listAccountIdsForUser: async () => ["acc_synthetic_other"] }],
    ["are not connected", undefined],
  ] as const)("changes nothing for an operator whose accounts %s, and still migrates badges", async (_, port) => {
    const store = createInMemoryEventStore();
    const runtime = createPayoutReviewHoldRuntime({ eventStore: store.eventStore, operatorAccounts: port });
    const unread = { name: "OperatorAccountRefusal", reason: "accounts-unread" };
    await expect(runtime.place({ ...command, source: "operator" }, operatorContext)).rejects.toMatchObject(unread);
    await expect(runtime.place(alert, operatorContext)).rejects.toMatchObject(unread);
    await expect(runtime.release({ ...command, source: "operator" }, operatorContext)).rejects.toMatchObject(unread);
    expect(store.readAllEvents()).toEqual([]);
    await expect(runtime.place({ ...command, source: "badge-migration" }, operatorContext)).resolves.toEqual({
      outcome: "placed",
      version: 1,
    });
  });

  it("records reason, source, source reference and actor on the stream-read view", async () => {
    const store = createInMemoryEventStore();
    const runtime = createPayoutReviewHoldRuntime({ eventStore: store.eventStore, operatorAccounts });
    await runtime.place(
      {
        accountId,
        reason: " Chargeback spike ",
        source: "risk-alert",
        sourceReference: "alert_synthetic",
        actorPermissions: ["payout-review-holds.manage"],
      },
      operatorContext,
    );
    await expect(runtime.get(accountId)).resolves.toMatchObject({
      accountId,
      active: true,
      streamExists: true,
      hasNonMigrationEvent: true,
      reason: "Chargeback spike",
      source: "risk-alert",
      sourceReference: "alert_synthetic",
      actorUserId: "usr_synthetic_operator",
      version: 1,
    });
  });
});
