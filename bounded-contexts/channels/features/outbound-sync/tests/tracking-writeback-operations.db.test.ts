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
import { enqueueTrackingWriteBack, reserveTrackingWriteBack, settleTrackingWriteBack } from "../api/tracking-writeback";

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
    const member = await pool.query("SELECT * FROM channel_tracking_writeback_operations WHERE operation_id=$1", [
      claim!.operationId,
    ]);
    await settleTrackingWriteBack(
      pool,
      member.rows[0] as never,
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
        member.rows[0] as never,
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
});
