import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { module as fulfillment } from "../../../index";
import {
  appendChannelPackageEvent,
  channelPackageStream,
  packageDispatchedEvent,
  packagePackedEvent,
  packageWriteBackRecordedEvent,
  packageWriteBackRetryQueuedEvent,
} from "../integrations/package-events";
import {
  attachChannelPackageLabel,
  createChannelPackage,
  dispatchChannelPackage,
  packAllChannelPackage,
  recordPackageWriteBack,
  retryRejectedTrackingWriteBack,
} from "../domain/package-shipping";
import { buildChannelPackageProjectionHandlers, readChannelPackageStates } from "../read-model/package-projection";

const context = {
  tenantId: "tnt_identity" as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: "acc_seller" as never },
};
const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;

function packageFixture(mode: "test" | "production" = "production", carrierName: string | null = "USPS") {
  const packageBase = createChannelPackage({
    packageId: "pkg_db_1",
    sellerAccountId: "acc_seller",
    tenantId: "tnt_identity",
    members: [
      {
        recordId: "cfr_db_1",
        externalOrderReference: "order-1",
        connectionId: "conn_1",
        providerKey: "tcgplayer",
        trackingEligible: true,
        lines: [{ lineId: "line_1", quantity: 1, packedQuantity: 0 }],
      },
      {
        recordId: "cfr_db_2",
        externalOrderReference: "order-2",
        connectionId: "conn_1",
        providerKey: "tcgplayer",
        trackingEligible: true,
        lines: [{ lineId: "line_2", quantity: 1, packedQuantity: 0 }],
      },
    ],
    purchase: {
      recordId: "cfr_db_1",
      orders: [
        { recordId: "cfr_db_1", externalOrderReference: "order-1" },
        { recordId: "cfr_db_2", externalOrderReference: "order-2" },
      ],
      state: "bought",
    },
    records: [
      { channelFulfillmentRecordId: "cfr_db_1", externalOrderReference: "order-1" },
      { channelFulfillmentRecordId: "cfr_db_2", externalOrderReference: "order-2" },
    ],
  });
  return attachChannelPackageLabel(packageBase, {
    mode,
    labelReference: "lbl_db_1",
    labelDocumentUrl: null,
    trackingIdentifier: "9400000000000000000001",
    carrierName,
    labelOrder: 0,
  });
}

/** Hosted PostgreSQL coverage. Never run this file on a workstation. */
describeDb("channel package lifecycle (hosted DB)", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["fulfillment"], "channel_package_lifecycle");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillment, pool);
  });

  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ fulfillment: pool });
  });

  it("projects pack and dispatch, and replay does not duplicate member write-back history", async () => {
    const store = createPostgresEventStore({ pool });
    const projection = buildChannelPackageProjectionHandlers(pool);
    const packageValue = packageFixture();
    const packed = await appendChannelPackageEvent(store, {
      packageId: packageValue.packageId,
      expectedVersion: "no_stream",
      context,
      event: packagePackedEvent(packageValue, {
        batchId: "batch_db_1",
        at: "2026-12-17T00:00:00.000Z",
        packageVersion: 1,
        mode: "all",
      }),
    });
    await projection[packed[0]!.eventType]!(toTransportEvent(packed[0]!));
    const dispatched = packageDispatchedEvent(packAllChannelPackage(packageValue, "2026-12-17T00:00:00.000Z"), {
      batchId: "batch_db_1",
      at: "2026-12-17T00:01:00.000Z",
      packageVersion: 2,
      attemptKey: "attempt_db_1",
    });
    const stored = await appendChannelPackageEvent(store, {
      packageId: packageValue.packageId,
      expectedVersion: 1,
      context,
      event: dispatched.event,
    });
    await projection[stored[0]!.eventType]!(toTransportEvent(stored[0]!));
    await projection[packed[0]!.eventType]!(toTransportEvent(packed[0]!));
    await projection[stored[0]!.eventType]!(toTransportEvent(stored[0]!));

    const row = await pool.query<{ package_version: number; packing: string; members: unknown }>(
      "SELECT package_version, packing, members FROM fulfillment_channel_package_pages WHERE package_id=$1",
      [packageValue.packageId],
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]).toMatchObject({ package_version: 2, packing: "packed" });
    expect(row.rows[0]!.members).toEqual(expect.arrayContaining([expect.objectContaining({ recordId: "cfr_db_1" })]));
    const members = row.rows[0]!.members as readonly {
      recordId: string;
      packedQuantityByLine: Record<string, number>;
      writeBacks: readonly { kind: string; labelReference: string; attemptKey: string; state: string }[];
    }[];
    expect(members.map((member) => member.recordId)).toEqual(["cfr_db_1", "cfr_db_2"]);
    expect(members[0]!.packedQuantityByLine).toEqual({ line_1: 1 });
    expect(members[1]!.packedQuantityByLine).toEqual({ line_2: 1 });
    expect(members.map((member) => member.writeBacks)).toEqual([
      [
        {
          kind: "tracking",
          labelReference: "lbl_db_1",
          attemptKey: "attempt_db_1:cfr_db_1",
          state: "pending",
          at: "2026-12-17T00:01:00.000Z",
        },
      ],
      [
        {
          kind: "tracking",
          labelReference: "lbl_db_1",
          attemptKey: "attempt_db_1:cfr_db_2",
          state: "pending",
          at: "2026-12-17T00:01:00.000Z",
        },
      ],
    ]);
    expect(channelPackageStream(packageValue.packageId)).toBe("fulfillment.channel-package-pkg_db_1");
  });

  it("projects a dispatch the connector cannot send as not-sent with its reason", async () => {
    const store = createPostgresEventStore({ pool });
    const projection = buildChannelPackageProjectionHandlers(pool);
    const packageValue = packageFixture("production", null);
    const packed = await appendChannelPackageEvent(store, {
      packageId: packageValue.packageId,
      expectedVersion: "no_stream",
      context,
      event: packagePackedEvent(packageValue, {
        batchId: "batch_db_1",
        at: "2026-12-17T00:00:00.000Z",
        packageVersion: 1,
        mode: "all",
      }),
    });
    await projection[packed[0]!.eventType]!(toTransportEvent(packed[0]!));
    const dispatched = packageDispatchedEvent(packAllChannelPackage(packageValue, "2026-12-17T00:00:00.000Z"), {
      batchId: "batch_db_1",
      at: "2026-12-17T00:01:00.000Z",
      packageVersion: 2,
      attemptKey: "attempt_db_2",
    });
    expect(dispatched.intents).toEqual([]);
    const stored = await appendChannelPackageEvent(store, {
      packageId: packageValue.packageId,
      expectedVersion: 1,
      context,
      event: dispatched.event,
    });
    await projection[stored[0]!.eventType]!(toTransportEvent(stored[0]!));

    const row = await pool.query<{ members: unknown }>(
      "SELECT members FROM fulfillment_channel_package_pages WHERE package_id=$1",
      [packageValue.packageId],
    );
    const members = row.rows[0]!.members as readonly { writeBacks: readonly Record<string, string>[] }[];
    expect(members.map((member) => member.writeBacks.map((writeBack) => [writeBack.state, writeBack.reason]))).toEqual([
      [["not-sent", "carrier-unavailable"]],
      [["not-sent", "carrier-unavailable"]],
    ]);
  });

  it("projects a rejected write-back, its retry and the retry's result, and replay changes nothing", async () => {
    const store = createPostgresEventStore({ pool });
    const projection = buildChannelPackageProjectionHandlers(pool);
    const packageId = packageFixture().packageId;
    const batchId = "batch_db_1";
    const recordId = "cfr_db_1";
    const labelReference = "lbl_db_1";
    const firstAttempt = `attempt_db_1:${recordId}`;
    const retryAttempt = "attempt_db_retry";
    const packedPackage = packAllChannelPackage(packageFixture(), "2026-12-17T00:00:00.000Z");
    const rejected = {
      recordId,
      labelReference,
      attemptKey: firstAttempt,
      kind: "tracking" as const,
      state: "rejected" as const,
      reason: "provider-refused",
      at: "2026-12-17T00:02:00.000Z",
    };
    const retry = { recordId, attemptKey: retryAttempt, at: "2026-12-17T00:03:00.000Z" };
    const applied = {
      recordId,
      labelReference,
      attemptKey: retryAttempt,
      kind: "tracking" as const,
      state: "applied" as const,
      operationId: "operation_db_2",
      at: "2026-12-17T00:04:00.000Z",
    };
    const dispatchedPackage = dispatchChannelPackage(packedPackage, "2026-12-17T00:01:00.000Z", "attempt_db_1").package;
    const rejectedPackage = recordPackageWriteBack(dispatchedPackage, rejected);
    const retriedPackage = retryRejectedTrackingWriteBack(rejectedPackage, retry).package;
    const events = [
      packagePackedEvent(packageFixture(), {
        batchId,
        at: "2026-12-17T00:00:00.000Z",
        packageVersion: 1,
        mode: "all",
      }),
      packageDispatchedEvent(packedPackage, {
        batchId,
        at: "2026-12-17T00:01:00.000Z",
        packageVersion: 2,
        attemptKey: "attempt_db_1",
      }).event,
      packageWriteBackRecordedEvent(dispatchedPackage, {
        batchId,
        packageVersion: 3,
        operationId: "operation_db_1",
        ...rejected,
      }),
      packageWriteBackRetryQueuedEvent(rejectedPackage, { batchId, packageVersion: 4, ...retry }).event!,
      packageWriteBackRecordedEvent(retriedPackage, { batchId, packageVersion: 5, ...applied }),
    ];
    const stored = [];
    for (const [index, event] of events.entries()) {
      const appended = await appendChannelPackageEvent(store, {
        packageId,
        expectedVersion: index === 0 ? "no_stream" : index,
        context,
        event,
      });
      stored.push(appended[0]!);
    }
    const readPage = async () =>
      (
        await pool.query<{ package_version: number; updated_at: Date; members: { writeBacks: unknown }[] }>(
          "SELECT package_version, updated_at, members FROM fulfillment_channel_package_pages WHERE package_id=$1",
          [packageId],
        )
      ).rows[0]!;

    // The seller's documents read the committed events, before any projection has run.
    const states = await readChannelPackageStates(pool, [packageId, "pkg_db_never_packed"]);
    expect([...states.keys()]).toEqual([packageId]);
    expect(states.get(packageId)).toMatchObject({
      version: 5,
      packing: "packed",
      dispatchedAt: "2026-12-17T00:01:00.000Z",
      trackingIdentifier: "9400000000000000000001",
      members: [
        { recordId, writeBacks: [{ state: "rejected", reason: "provider-refused" }, { state: "applied" }] },
        { recordId: "cfr_db_2", writeBacks: [{ state: "pending" }] },
      ],
    });

    for (const event of stored) await projection[event.eventType]!(toTransportEvent(event));
    const page = await readPage();
    expect(page.package_version).toBe(5);
    expect(page.updated_at.toISOString()).toBe(applied.at);
    expect(page.members.map((member) => member.writeBacks)).toEqual([
      [
        {
          kind: "tracking",
          labelReference,
          attemptKey: firstAttempt,
          state: "rejected",
          at: rejected.at,
          reason: "provider-refused",
          operationId: "operation_db_1",
        },
        {
          kind: "tracking",
          labelReference,
          attemptKey: retryAttempt,
          state: "applied",
          at: applied.at,
          operationId: "operation_db_2",
        },
      ],
      [
        {
          kind: "tracking",
          labelReference,
          attemptKey: "attempt_db_1:cfr_db_2",
          state: "pending",
          at: "2026-12-17T00:01:00.000Z",
        },
      ],
    ]);

    for (const event of stored) await projection[event.eventType]!(toTransportEvent(event));
    expect(await readPage()).toEqual(page);
  });
  it("refuses a stale package expectedVersion at the event-store boundary", async () => {
    const store = createPostgresEventStore({ pool });
    const packageValue = packageFixture();
    const event = packagePackedEvent(packageValue, {
      batchId: "batch_db_1",
      at: "2026-12-17T00:00:00.000Z",
      packageVersion: 1,
      mode: "all",
    });
    await appendChannelPackageEvent(store, {
      packageId: packageValue.packageId,
      expectedVersion: "no_stream",
      context,
      event,
    });
    await expect(
      appendChannelPackageEvent(store, {
        packageId: packageValue.packageId,
        expectedVersion: "no_stream",
        context,
        event,
      }),
    ).rejects.toThrow();
  });

  it("refuses dispatch for a test-mode label before writing package or record streams", async () => {
    const store = createPostgresEventStore({ pool });
    const testPackage = packAllChannelPackage(packageFixture("test"), "2026-12-17T00:00:00.000Z");
    expect(() => dispatchChannelPackage(testPackage, "2026-12-17T00:01:00.000Z", "attempt_db_test")).toThrow(
      "Test labels never mark an order shipped.",
    );
    expect(await store.readAll()).toEqual([]);
  });
});
