import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootstrapContextDatabase,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as channelsModule } from "../../../index";
import {
  enqueueTrackingWriteBack,
  deriveTrackingWriteBackOperationId,
  lockReservedTrackingWriteBacks,
  recoverExpiredTrackingWriteBacks,
  reserveTrackingWriteBack,
  settleTrackingWriteBack,
} from "../api/tracking-writeback";
import { payloadDigest } from "../api/payload-digest";
import type { ClaimedShipWithoutTrackingOutcome } from "../domain/tracking-writeback-codec";
import { buildTrackingWriteBackProjectionHandlers } from "../read-model/tracking-writeback-projection";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for Channels DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
let pool: PgTransactionalPool;

const payload = {
  kind: "tracking-writeback" as const,
  version: 1 as const,
  connectionId: "conn_tracking",
  packageId: "pkg_tracking",
  recordId: "record_tracking",
  externalOrderReference: "TCG-TRACKING",
  providerKey: "tcgplayer" as const,
  carrier: "USPS" as const,
  trackingIdentifier: "940011",
  labelReference: "label_tracking",
  attemptKey: "attempt_tracking",
  publicUrl: null,
  shippedMessage: null,
};
const shipPayload = {
  kind: "ship-without-tracking" as const,
  version: 1 as const,
  connectionId: "conn_tracking",
  packageId: "pkg_letter",
  recordId: "record_letter",
  externalOrderReference: "TCG-LETTER",
  providerKey: "tcgplayer" as const,
  labelReference: "label_letter",
  attemptKey: "attempt_letter",
  shippedMessage: null,
};

const letterKey = (attemptKey: string) => ({
  kind: "ship-without-tracking" as const,
  connectionId: shipPayload.connectionId,
  attemptKey,
});

describeDb("tracking write-back operation claim/report fences", () => {
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["channels"], "tracking_writeback_operations");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createMultiContextTestPools(urls).channels;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ channels: pool });
    await bootstrapContextDatabase(channelsModule, pool);
  });
  afterAll(async () => closeMultiContextTestPools({ channels: pool }));

  it("claims one seller-scoped operation, settles it once, and does not leak it to another connection", async () => {
    await enqueueTrackingWriteBack(pool, {
      tenantId: "tnt_tracking" as never,
      sellerAccountId: "acc_tracking" as never,
      payload,
      at: "2026-12-17T00:00:00.000Z",
    });
    const claim = await reserveTrackingWriteBack(pool, {
      connectionId: payload.connectionId,
      providerIdentity: { providerKey: "tcgplayer", environment: "production" },
      claimant: { claimantKind: "connector", claimantId: "connector_tracking" },
      reservationId: "reservation_tracking",
      reservedAt: "2026-12-17T00:00:01.000Z",
      leaseExpiresAt: "2026-12-17T00:01:01.000Z",
      attemptId: "attempt_id_tracking",
    });
    expect(claim).toMatchObject({ connectionId: payload.connectionId, recordId: payload.recordId });
    expect(
      await reserveTrackingWriteBack(pool, {
        connectionId: "other_connection",
        providerIdentity: { providerKey: "tcgplayer", environment: "production" },
        claimant: { claimantKind: "connector", claimantId: "other_connector" },
        reservationId: "other_reservation",
        reservedAt: "2026-12-17T00:00:01.000Z",
        leaseExpiresAt: "2026-12-17T00:01:01.000Z",
        attemptId: "other_attempt",
      }),
    ).toBeNull();
    const [member] = await lockReservedTrackingWriteBacks(pool, "reservation_tracking");
    expect(member).toMatchObject({ operationId: claim!.operationId, status: "in-flight" });
    await settleTrackingWriteBack(
      pool,
      member!,
      {
        operationKind: "tcgplayer-tracking-writeback",
        operationId: claim!.operationId,
        attemptId: claim!.attemptId,
        claimGeneration: claim!.claimGeneration,
        recordId: payload.recordId,
        payloadDigest: claim!.payloadDigest,
        outcome: { kind: "rejected", reason: "provider-rejected" },
      },
      "2026-12-17T00:00:02.000Z",
    );
    await expect(
      settleTrackingWriteBack(
        pool,
        member!,
        {
          operationKind: "tcgplayer-tracking-writeback",
          operationId: claim!.operationId,
          attemptId: claim!.attemptId,
          claimGeneration: claim!.claimGeneration,
          recordId: payload.recordId,
          payloadDigest: claim!.payloadDigest,
          outcome: { kind: "rejected", reason: "provider-rejected" },
        },
        "2026-12-17T00:00:03.000Z",
      ),
    ).rejects.toThrow();
  });

  it("settles an expired lease as unknown and preserves ordered split-shipment work", async () => {
    await enqueueTrackingWriteBack(pool, {
      tenantId: "tnt_tracking" as never,
      sellerAccountId: "acc_tracking" as never,
      payload,
      at: "2026-12-17T00:00:00.000Z",
    });
    await enqueueTrackingWriteBack(pool, {
      tenantId: "tnt_tracking" as never,
      sellerAccountId: "acc_tracking" as never,
      payload: {
        ...payload,
        packageId: "pkg_tracking_2",
        recordId: "record_tracking_2",
        attemptKey: "attempt_tracking_2",
      },
      at: "2026-12-17T00:00:01.000Z",
    });
    const secondOperationId = deriveTrackingWriteBackOperationId({
      connectionId: payload.connectionId,
      attemptKey: "attempt_tracking_2",
    });
    const claim = await reserveTrackingWriteBack(pool, {
      connectionId: payload.connectionId,
      providerIdentity: { providerKey: "tcgplayer", environment: "production" },
      claimant: { claimantKind: "connector", claimantId: "connector_tracking" },
      reservationId: "reservation_expiring",
      reservedAt: "2026-12-17T00:00:02.000Z",
      leaseExpiresAt: "2026-12-17T00:01:01.000Z",
      attemptId: "attempt_id_expiring",
    });
    expect(claim).not.toBeNull();
    expect(
      await reserveTrackingWriteBack(pool, {
        connectionId: payload.connectionId,
        providerIdentity: { providerKey: "tcgplayer", environment: "production" },
        claimant: { claimantKind: "connector", claimantId: "connector_tracking" },
        reservationId: "reservation_blocked",
        reservedAt: "2026-12-17T00:00:03.000Z",
        leaseExpiresAt: "2026-12-17T00:01:02.000Z",
        attemptId: "attempt_id_blocked",
      }),
    ).toBeNull();
    const expired = await recoverExpiredTrackingWriteBacks(pool, "2026-12-17T00:02:00.000Z");
    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({
      operationId: claim!.operationId,
      status: "failed",
      outcome: { kind: "outcome-unknown", reason: "lease-expired" },
    });
    const next = await reserveTrackingWriteBack(pool, {
      connectionId: payload.connectionId,
      providerIdentity: { providerKey: "tcgplayer", environment: "production" },
      claimant: { claimantKind: "connector", claimantId: "connector_tracking" },
      reservationId: "reservation_next",
      reservedAt: "2026-12-17T00:02:01.000Z",
      leaseExpiresAt: "2026-12-17T00:03:01.000Z",
      attemptId: "attempt_id_next",
    });
    expect(next?.operationId).toBe(secondOperationId);
  });

  it("releases a not-attempted detail refusal back to pending without a reported fact", async () => {
    await enqueueTrackingWriteBack(pool, {
      tenantId: "tnt_tracking" as never,
      sellerAccountId: "acc_tracking" as never,
      payload,
      at: "2026-12-17T00:00:00.000Z",
    });
    const claim = await reserveTrackingWriteBack(pool, {
      connectionId: payload.connectionId,
      providerIdentity: { providerKey: "tcgplayer", environment: "production" },
      claimant: { claimantKind: "connector", claimantId: "connector_tracking" },
      reservationId: "reservation_not_attempted",
      reservedAt: "2026-12-17T00:00:01.000Z",
      leaseExpiresAt: "2026-12-17T00:01:01.000Z",
      attemptId: "attempt_id_not_attempted",
    });
    const [member] = await lockReservedTrackingWriteBacks(pool, "reservation_not_attempted");
    expect(member).toMatchObject({ operationId: claim!.operationId, status: "in-flight" });
    const beforeFact = await pool.query(
      "SELECT count(*)::integer AS count FROM event_store_events WHERE event_type='channels.tracking-writeback.reported'",
    );
    const released = await settleTrackingWriteBack(
      pool,
      member!,
      {
        operationKind: "tcgplayer-tracking-writeback",
        operationId: claim!.operationId,
        attemptId: claim!.attemptId,
        claimGeneration: claim!.claimGeneration,
        recordId: payload.recordId,
        payloadDigest: claim!.payloadDigest,
        outcome: { kind: "not-attempted", reason: "detail-unavailable" },
      },
      "2026-12-17T00:00:02.000Z",
    );
    expect(released).toBe("released");
    const releasedRow = await pool.query(
      "SELECT status,attempt_id,claimant_kind,claim_owner_id,reservation_id,claimed_until,outcome FROM channel_tracking_writeback_operations WHERE operation_id=$1",
      [claim!.operationId],
    );
    expect(releasedRow.rows[0]).toMatchObject({
      status: "pending",
      attempt_id: null,
      claimant_kind: null,
      claim_owner_id: null,
      reservation_id: null,
      claimed_until: null,
      outcome: null,
    });
    expect(
      await reserveTrackingWriteBack(pool, {
        connectionId: payload.connectionId,
        providerIdentity: { providerKey: "tcgplayer", environment: "production" },
        claimant: { claimantKind: "connector", claimantId: "connector_tracking" },
        reservationId: "reservation_reclaim",
        reservedAt: "2026-12-17T00:00:03.000Z",
        leaseExpiresAt: "2026-12-17T00:01:03.000Z",
        attemptId: "attempt_id_reclaim",
      }),
    ).not.toBeNull();
    const afterFact = await pool.query(
      "SELECT count(*)::integer AS count FROM event_store_events WHERE event_type='channels.tracking-writeback.reported'",
    );
    expect(afterFact.rows[0]?.count).toBe(beforeFact.rows[0]?.count);
  });

  it("claims ship-without-tracking in enqueue order with tracking work", async () => {
    await enqueueTrackingWriteBack(pool, {
      tenantId: "tnt_tracking" as never,
      sellerAccountId: "acc_tracking" as never,
      payload: shipPayload,
      at: "2026-12-17T00:00:00.000Z",
    });
    const claim = await reserveTrackingWriteBack(pool, {
      connectionId: shipPayload.connectionId,
      providerIdentity: { providerKey: "tcgplayer", environment: "production" },
      claimant: { claimantKind: "connector", claimantId: "connector_tracking" },
      reservationId: "reservation_letter",
      reservedAt: "2026-12-17T00:00:01.000Z",
      leaseExpiresAt: "2026-12-17T00:01:01.000Z",
      attemptId: "attempt_id_letter",
      operationKinds: ["tcgplayer-ship-without-tracking"],
    });
    expect(claim).toMatchObject({ operationKind: "tcgplayer-ship-without-tracking", payload: shipPayload });
  });

  it("hands a letter's message only to an extension that says it can send one, and the letter to every other", async () => {
    const publicUrl = "https://track.easypost.com/track/v1/trk_1";
    const letter = { ...shipPayload, version: 2 as const, publicUrl, shippedMessage: `Track: ${publicUrl}` };
    const enqueue = (attemptKey: string, recordId: string) =>
      enqueueTrackingWriteBack(pool, {
        tenantId: "tnt_tracking",
        sellerAccountId: "acc_tracking",
        payload: { ...letter, attemptKey, recordId, externalOrderReference: `TCG-${recordId}` },
        at: "2026-12-17T00:00:00.000Z",
      });
    const reserve = (suffix: string, letterMessages: boolean) =>
      reserveTrackingWriteBack(pool, {
        connectionId: letter.connectionId,
        providerIdentity: { providerKey: "tcgplayer", environment: "production" },
        claimant: { claimantKind: "connector", claimantId: "connector_tracking" },
        reservationId: `reservation_${suffix}`,
        reservedAt: "2026-12-17T00:00:01.000Z",
        leaseExpiresAt: "2026-12-17T00:01:01.000Z",
        attemptId: `attempt_id_${suffix}`,
        operationKinds: ["tcgplayer-ship-without-tracking"],
        letterMessages,
      });
    const settle = async (suffix: string, outcome: ClaimedShipWithoutTrackingOutcome["outcome"]) => {
      const [member] = await lockReservedTrackingWriteBacks(pool, `reservation_${suffix}`);
      return settleTrackingWriteBack(
        pool,
        member!,
        {
          operationKind: "tcgplayer-ship-without-tracking",
          operationId: member!.operationId,
          attemptId: member!.attemptId!,
          claimGeneration: member!.claimGeneration,
          recordId: member!.recordId,
          payloadDigest: member!.payloadDigest,
          outcome,
        },
        "2026-12-17T00:00:02.000Z",
      );
    };

    await enqueue("attempt_new", "new");
    const current = await reserve("new", true);
    expect(current!.payload).toMatchObject({ version: 2, publicUrl, shippedMessage: letter.shippedMessage });
    expect(await settle("new", { kind: "applied", message: "sent" })).toBe("terminal");

    await enqueue("attempt_old", "old");
    const older = await reserve("old", false);
    // Byte for byte what an installed extension built before this accepts.
    const first = { ...shipPayload, attemptKey: "attempt_old", recordId: "old", externalOrderReference: "TCG-old" };
    expect(older!.payload).toEqual(first);
    expect(older!.payloadDigest).toBe(payloadDigest(first));
    expect(older!.operationId).toBe(deriveTrackingWriteBackOperationId(letterKey("attempt_old")));
    // Given back and claimed after an update, it is still the letter the extension already kept.
    expect(await settle("old", { kind: "not-attempted", reason: "not-ready" })).toBe("released");
    const again = await reserve("again", true);
    expect(again).toMatchObject({ operationId: older!.operationId, payloadDigest: older!.payloadDigest });
    expect(await settle("again", { kind: "applied", message: "disabled" })).toBe("terminal");
  });

  it("keeps a finished write-back finished when its projection group is rebuilt", async () => {
    const dispatch = () =>
      buildTrackingWriteBackProjectionHandlers(pool)["fulfillment.channel-package.dispatched"]!({
        tenantId: "tnt_tracking",
        data: {
          packageId: payload.packageId,
          batchId: "batch_tracking",
          purchaseRecordId: "purchase_tracking",
          sellerAccountId: "acc_tracking",
          occurredAt: "2026-12-17T00:00:00.000Z",
          packageVersion: 2,
          labelReference: payload.labelReference,
          trackingIdentifier: payload.trackingIdentifier,
          publicTrackingUrl: null,
          carrierName: "USPS",
          providerMode: "production",
          members: [
            {
              recordId: payload.recordId,
              externalOrderReference: payload.externalOrderReference,
              connectionId: payload.connectionId,
              providerKey: "tcgplayer",
              kind: "tracking",
              attemptKey: payload.attemptKey,
              state: "pending",
              lines: [],
            },
          ],
        },
      } as never);
    const reserve = (suffix: string) =>
      reserveTrackingWriteBack(pool, {
        connectionId: payload.connectionId,
        providerIdentity: { providerKey: "tcgplayer", environment: "production" },
        claimant: { claimantKind: "connector", claimantId: "connector_tracking" },
        reservationId: `reservation_${suffix}`,
        reservedAt: "2026-12-17T00:00:01.000Z",
        leaseExpiresAt: "2026-12-17T00:01:01.000Z",
        attemptId: `attempt_id_${suffix}`,
      });
    const stored = async () => (await pool.query("SELECT * FROM channel_tracking_writeback_operations")).rows;

    await dispatch();
    const claim = await reserve("applied");
    const [member] = await lockReservedTrackingWriteBacks(pool, "reservation_applied");
    await settleTrackingWriteBack(
      pool,
      member!,
      {
        operationKind: "tcgplayer-tracking-writeback",
        operationId: claim!.operationId,
        attemptId: claim!.attemptId,
        claimGeneration: claim!.claimGeneration,
        recordId: payload.recordId,
        payloadDigest: claim!.payloadDigest,
        outcome: { kind: "applied", message: "disabled" },
      },
      "2026-12-17T00:00:02.000Z",
    );
    const before = await stored();
    expect(before).toMatchObject([{ status: "succeeded", attempt_count: 1 }]);

    const replay = vi.fn(async () => {
      await dispatch();
    });
    await rebuildProjectionGroup(declaredWriteBackGroup(replay));

    expect(replay).toHaveBeenCalledTimes(1);
    expect(await stored()).toEqual(before);
    expect(await reserve("after_rebuild")).toBeNull();
  });
});

/** The declared projection group over the test database, with `replay` standing in for its one subscription. */
function declaredWriteBackGroup(replay: () => Promise<void>) {
  const declared = channelsModule.projectionGroups?.find(
    (group) => group.projectionName === "channel-tracking-writeback",
  );
  if (!declared) throw new Error("Missing the Channels tracking write-back projection group.");
  let replayed = false;
  const status = {
    checkpointKey: "channels-writeback-rebuild",
    subscriptionName: "channels-writeback-rebuild",
    projectionName: declared.projectionName,
    sourceContextName: "fulfillment",
    targetContextName: "channels",
    subscriptionVersion: 1,
    initialized: true,
    recoveryRequired: false,
    lastGlobalPosition: "0",
    sourceHeadGlobalPosition: "0",
    outstandingEventCount: "0",
    processedEvents: 0,
    state: "caught-up",
    lastError: null,
    blockedStreamCount: 0,
    poisonEventCount: 0,
    updatedAt: "2026-12-17T00:00:00.000Z",
  } as const;
  const runner = {
    ...status,
    order: 1,
    runOnce: async () => {
      if (replayed) return { processed: 0, blockedStreams: 0, poisonEvents: 0 };
      replayed = true;
      await replay();
      return { processed: 1, blockedStreams: 0, poisonEvents: 0 };
    },
    getStatus: () => status,
    refreshStatus: async () => status,
    reset: async () => {
      replayed = false;
    },
    retryBlockedStream: vi.fn(),
  };
  return resolveModuleProjectionGroups(
    [
      {
        contextName: "channels",
        module: { ...channelsModule, buildProjectionGroups: undefined, projectionGroups: [declared] },
        services: {},
        pool,
        projectionHandlerSets: [],
      },
    ] as never,
    [runner] as never,
  )[0]!;
}
