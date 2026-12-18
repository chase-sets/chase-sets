import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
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
});
