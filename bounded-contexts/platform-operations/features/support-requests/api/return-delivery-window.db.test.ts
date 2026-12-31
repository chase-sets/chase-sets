// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  resetProjectionGroup,
  resolveModuleProjectionGroups,
  syncLocalProjectionGroups,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as platformOperationsModule } from "../../../index";
import {
  decideSupportRequest,
  evolveSupportRequest,
  initialSupportRequestState,
  type SupportRequestCommand,
  type SupportRequestEvent,
} from "../domain/domain";
import { normalizeRemedyAuthorization } from "../domain/remedy";
import { actorContext, attemptId, buyer, participantFixture, responseSeller } from "./participant-attempt.test-support";
import { createSupportRequestRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for return delivery window tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["platform-operations", "fulfillment"] as const;
const labels = "support-return-label-source-projection";
const seller = "acc_seller";
const resolvedAt = "2026-09-01T12:00:00.000Z";
const delivered = "2026-09-10T15:00:00.000Z";
const soon = "2026-09-10T15:05:00.000Z";
const windowEnd = "2026-09-15T15:00:00.000Z";
const context = actorContext(buyer);

describeDb("starting a return's inspection window when the carrier delivers it", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "support_return_window");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await db().query(composeModuleSchemaSql(platformOperationsModule));
    await pools.fulfillment.query(composeModuleSchemaSql({ schemaSql: "" }));
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it("records the carrier's delivery once and releases the refund when the window ends", async () => {
    await returnCase("sup_1");
    await shippedBack("sup_1");
    await sync();
    expect(await sweep(soon)).toMatchObject({ returnDeliveriesRecorded: 0, returnRefundsReleased: 0 });

    await arrived("sup_1", delivered);
    await sync();
    expect(await sweep(soon)).toMatchObject({ returnDeliveriesRecorded: 1, returnRefundsReleased: 0 });
    expect(await facts("sup_1", "return-delivered")).toEqual([
      {
        supportRequestId: "sup_1",
        orderId: "ord_sup_1",
        deliveredAt: delivered,
        returnRefundReleaseDueAt: windowEnd,
        recordedByAccountId: null,
        recordedByRole: null,
      },
    ]);

    // The page still waits for the delivery: another pass finds the case and leaves it as it is.
    expect(await sweep(soon)).toMatchObject({ returnDeliveriesRecorded: 0 });
    await sync();
    expect(await sweep("2026-09-15T14:59:59.999Z")).toMatchObject({ returnRefundsReleased: 0 });
    expect(await sweep(windowEnd)).toMatchObject({ returnDeliveriesRecorded: 0, returnRefundsReleased: 1 });
    expect(await facts("sup_1", "return-refund-released")).toMatchObject([
      { releasedAt: windowEnd, releasedByRole: null },
    ]);

    // Everything Fulfillment reported is read again.
    await sync();
    await resetProjectionGroup(labelGroup());
    await sync();
    await sweep(windowEnd);
    expect(await facts("sup_1", "return-delivered")).toHaveLength(1);
    expect(await facts("sup_1", "return-refund-released")).toHaveLength(1);
  });

  it("keeps a delivery that is reported before the case waits for it", async () => {
    await shippedBack("sup_1");
    await arrived("sup_1", delivered);
    await returnCase("sup_1", [], false);
    await sync();

    await append("sup_1", [resolve]);
    await sync();
    expect(await sweep(soon)).toMatchObject({ returnDeliveriesRecorded: 1 });
  });

  it("records the delivery of a case that closed while the item was on its way, and lets its seller object", async () => {
    await returnCase("sup_1", [{ type: "CloseSupportRequest", closedAt: "2026-09-08T12:00:00.000Z" }]);
    await shippedBack("sup_1");
    await arrived("sup_1", delivered);
    await sync();
    expect(await sweep(soon)).toMatchObject({ returnDeliveriesRecorded: 1 });
    await sync();

    const participants = participantFixture(store(), db());
    const dispute = ["return-condition-dispute", { reason: "The corner is bent." }, "sup_1"] as const;
    const disputed = { id: "sup_1", status: "return-condition-disputed" };
    const objects = () => participants.executeParticipant(...dispute, attemptId, responseSeller);
    expect(await objects()).toMatchObject(disputed);
    // The same attempt again answers the same, and the case's history still reads.
    expect(await objects()).toMatchObject(disputed);
    await sync();
    expect(await participants.lookup(...dispute, attemptId, responseSeller)).toMatchObject({
      outcome: "committed",
      result: disputed,
    });
    expect(await facts("sup_1", "return-condition-disputed")).toHaveLength(1);
    expect(await sweep(windowEnd)).toMatchObject({ returnRefundsReleased: 0 });
    await runtime().releaseReturnRefund({ supportRequestId: "sup_1", accountId: "acc_support" }, context);
    expect(await facts("sup_1", "return-refund-released")).toMatchObject([{ releasedByRole: "support" }]);
  });

  it("shows both sides the objection and support's decision, and refuses to decide or release again", async () => {
    await returnCase("sup_1");
    const read = (party: string | null) => runtime().getReturnDecision({ supportRequestId: "sup_1", party });
    expect(await read(null)).toEqual({ objection: null, decision: null, maximumRefundAmount: null });
    await append("sup_1", [
      { type: "RecordReturnDelivery", deliveredAt: delivered, recordedByRole: "support" },
      {
        type: "DisputeReturnCondition",
        disputedAt: soon,
        reason: "It came back creased.",
        disputedByAccountId: seller as never,
      },
    ]);
    const objection = { reason: "It came back creased.", disputedAt: soon };
    // An older case, whose history ends at the objection.
    for (const party of [buyer.accountId, seller]) expect(await read(party)).toEqual({ objection, decision: null });
    await sync();
    const gate = async () =>
      (await runtime().getSupportOperationsRequest("sup_1", soon))?.return_refund_gate_status ?? null;
    expect(await gate()).toBe("return-condition-disputed");

    const decision = {
      outcome: "none",
      refundAmount: null,
      reason: "The photos show a new crease.",
      decidedAt: "2026-09-12T09:00:00.000Z",
    };
    await store().appendToStream({
      streamId: "support.support-request-sup_1",
      expectedVersion: "any",
      context,
      events: [
        {
          eventType: "support.support-request.return-decided",
          payload: { supportRequestId: "sup_1", orderId: "ord_sup_1", ...decision, decidedByAccountId: "acc_support" },
        },
      ],
    });
    for (const party of [buyer.accountId, seller]) expect(await read(party)).toEqual({ objection, decision });
    expect(await read(null)).toEqual({
      objection,
      decision: { ...decision, decidedByAccountId: "acc_support" },
      maximumRefundAmount: null,
    });
    expect(await read("acc_stranger")).toBeNull();
    for (const supportRequestId of ["sup_missing", "sup_1; x"]) {
      expect(await runtime().getReturnDecision({ supportRequestId, party: null })).toBeNull();
    }
    await sync();
    expect(await gate()).toBe("return-refund-declined");
    expect(await sweep("2026-12-01T00:00:00.000Z")).toMatchObject({ returnRefundsReleased: 0 });
    await expect(
      runtime().releaseReturnRefund({ supportRequestId: "sup_1", accountId: "acc_support" }, context),
    ).rejects.toThrow("This case has no pending return refund for support to release.");
  });

  it("gives the seller the whole window when the delivery becomes known late", async () => {
    await returnCase("sup_1");
    await shippedBack("sup_1");
    await arrived("sup_1", delivered);
    await sync();
    await sweep("2026-10-01T08:00:00.000Z");
    expect(await facts("sup_1", "return-delivered")).toMatchObject([
      { deliveredAt: delivered, returnRefundReleaseDueAt: "2026-10-06T08:00:00.000Z" },
    ]);
  });

  it("leaves a case with a proposed remedy, a cancelled case and another case's return alone", async () => {
    const remedy = normalizeRemedyAuthorization("sup_remedy" as never, {
      type: "AuthorizeSupportRemedy",
      remedyId: "rmd_01J00000000000000000000000" as never,
      coverageId: null,
      remedy: { kind: "full-refund", amount: "24.00", currencyCode: "usd" },
      allocation: {
        sellerFundedAmount: "24.00",
        platformFundedAmount: "0.00",
        currencyCode: "usd",
        fundingKind: "seller-funded",
      },
      returnDirective: "return-to-seller",
      refundTrigger: "facility-intake",
      policyVersion: "coverage-2026-07",
      reasonCode: "seller-fault",
      idempotencyKey: "authorize-1",
      authorizedAt: "2026-09-02T12:00:00.000Z",
    });
    await returnCase("sup_remedy", [
      {
        type: "ProposeSupportRemedy",
        terms: remedy,
        proposedByAccountId: "acc_support" as never,
        proposedByUserId: "usr_support" as never,
        permissionUsed: "support.remedies.propose",
        rationale: "The seller pays.",
        evidenceReferences: ["evidence-1"],
        reservationExpiresAt: null,
        requiredApprovalCount: 1,
        requiresElevatedApproval: false,
        returnOverrideUsed: false,
        returnExceptionReasonCode: null,
      },
    ]);
    await returnCase(
      "sup_cancelled",
      [{ type: "CancelSupportRequest", cancelledAt: resolvedAt, reason: "Settled between us." }],
      false,
    );
    await returnCase("sup_waiting");
    for (const id of ["sup_remedy", "sup_cancelled", "sup_waiting", "sup_other"]) await shippedBack(id);
    for (const id of ["sup_remedy", "sup_cancelled", "sup_other"]) await arrived(id, delivered);
    await sync();
    expect(await sweep(soon)).toMatchObject({ returnDeliveriesRecorded: 0 });

    // Staff can still record one the carrier never reported.
    await runtime().recordReturnDelivery(
      { supportRequestId: "sup_waiting", accountId: "acc_support", deliveredAt: delivered, scope: "operations" },
      context,
    );
    expect(await facts("sup_waiting", "return-delivered")).toMatchObject([
      { returnRefundReleaseDueAt: windowEnd, recordedByRole: "support" },
    ]);
  });

  it("goes on to the next case when one refuses", async () => {
    await returnCase("sup_1");
    await returnCase("sup_2");
    await shippedBack("sup_1");
    await shippedBack("sup_2");
    await arrived("sup_1", delivered);
    await arrived("sup_2", "2026-09-10T15:01:00.000Z");
    await sync();
    await runtime().recordReturnDelivery(
      { supportRequestId: "sup_1", accountId: "acc_support", deliveredAt: delivered, scope: "operations" },
      context,
    );
    expect(await sweep(soon)).toMatchObject({ returnDeliveriesRecorded: 1 });
    expect(await facts("sup_1", "return-delivered")).toHaveLength(1);
    expect(await facts("sup_2", "return-delivered")).toHaveLength(1);
  });

  const db = () => pools["platform-operations"];
  const store = () => createPostgresEventStore({ pool: db() });
  const services = () => platformOperationsModule.createServices(createProjectionAwarePool(db()), {});
  const runtime = () =>
    createSupportRequestRuntime({
      eventStore: store(),
      checkpointStore: { loadCheckpoint: async () => "0" as never, saveCheckpoint: async () => {} },
      db: db(),
    });
  const sweep = (now: string) => runtime().sweepSupportRequestDeadlines({ now }, context);

  const resolve: SupportRequestCommand = {
    type: "ResolveSupportRequest",
    resolutionType: "return-for-refund",
    summary: "Return the item.",
    refundAmount: null,
    resolvedByAccountId: "acc_support" as never,
    resolvedByRole: "support",
    resolvedAt,
    responsibility: "undetermined",
    evidenceBasis: { type: "insufficient-evidence", reference: "review-1" },
    responsibilityReasonCode: "product-damaged.conflicting-evidence",
  };

  async function returnCase(id: string, after: readonly SupportRequestCommand[] = [], resolved = true) {
    await append(id, [
      {
        type: "OpenSupportRequest",
        supportRequestId: id as never,
        orderId: `ord_${id}` as never,
        orderTotalAmount: "24.00",
        buyerAccountId: buyer.accountId as never,
        sellerAccountId: seller as never,
        flowType: "product-damaged",
        openedByAccountId: buyer.accountId as never,
        openedByRole: "buyer",
        openedAt: "2026-08-31T12:00:00.000Z",
      },
      ...(resolved ? [resolve] : []),
      ...after,
    ]);
  }

  async function append(id: string, commands: readonly SupportRequestCommand[]) {
    const streamId = `support.support-request-${id}`;
    const stored = await db().query<{ type: string; data: never }>(
      "SELECT event_type AS type, payload AS data FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version",
      [streamId],
    );
    let state = (stored.rows as SupportRequestEvent[]).reduce(evolveSupportRequest, initialSupportRequestState);
    const events: SupportRequestEvent[] = [];
    for (const command of commands) {
      const next = decideSupportRequest(state, command);
      events.push(...next);
      state = next.reduce(evolveSupportRequest, state);
    }
    await store().appendToStream({
      streamId,
      expectedVersion: "any",
      context,
      events: events.map((event) => ({ eventType: event.type, payload: event.data as unknown as JsonObject })),
    });
  }

  const reported = (id: string, type: string, payload: JsonObject) =>
    createPostgresEventStore({ pool: pools.fulfillment }).appendToStream({
      streamId: `fulfillment.return-shipment-rsh_${id}`,
      expectedVersion: "any",
      context,
      events: [
        { eventType: `fulfillment.return-shipment.${type}`, payload: { returnShipmentId: `rsh_${id}`, ...payload } },
      ],
    });
  const shippedBack = (id: string) =>
    reported(id, "requested.v2", {
      supportRequestId: id,
      costPayer: "seller",
      shipByDeadlineAt: "2026-09-15T12:00:00.000Z",
      returnByDeadlineAt: "2026-10-15T12:00:00.000Z",
      requestedAt: resolvedAt,
    });
  const arrived = (id: string, deliveredAt: string) =>
    reported(id, "delivered.v1", { supportRequestId: id, deliveredAt });

  async function facts(id: string, type: string) {
    const result = await db().query<{ payload: JsonObject }>(
      `SELECT payload FROM event_store_events
       WHERE stream_id = $1 AND event_type = $2 ORDER BY stream_version`,
      [`support.support-request-${id}`, `support.support-request.${type}`],
    );
    return result.rows.map((row) => row.payload);
  }

  async function sync() {
    const current = services();
    await syncLocalProjectionGroups({
      contextName: "platform-operations",
      module: platformOperationsModule,
      services: current,
      pool: db(),
      projectionHandlerSets: current.projectors.filter((set) => set.projectionName === "support-request-projection"),
    });
    await syncProjectionGroup(labelGroup());
  }

  function labelGroup() {
    const current = services();
    const runners = platformOperationsModule.buildSubscriptions!(current)
      .filter((subscription) => subscription.projectionName === labels)
      .map((subscription) => createSubscriptionRunner("platform-operations", db(), pools.fulfillment, subscription));
    const [resolved] = resolveModuleProjectionGroups(
      [
        {
          contextName: "platform-operations",
          pool: db(),
          services: current,
          projectionHandlerSets: [],
          module: {
            ...platformOperationsModule,
            eventSubscriptions: platformOperationsModule.eventSubscriptions?.filter((s) => s.projectionName === labels),
            projectionGroups: platformOperationsModule.projectionGroups?.filter((g) => g.projectionName === labels),
          },
        },
      ],
      runners,
    );
    if (!resolved) throw new Error(`Missing Platform Operations projection group ${labels}.`);
    return resolved;
  }
});
