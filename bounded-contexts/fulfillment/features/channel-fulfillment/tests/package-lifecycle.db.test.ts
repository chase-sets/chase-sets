import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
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
import { channelFulfillmentRecordId } from "../domain/record";
import { readOrderPostage } from "../read-model/order-postage";
import { buildChannelPackageProjectionHandlers, readChannelPackageStates } from "../read-model/package-projection";
import {
  claimReservedPostageOperation,
  findPostageOperationsByDigests,
  listOpenChannelLabelVoids,
  lockShippableChannelLabel,
  lockUnshippedChannelLabel,
  recordChannelLabelVoided,
  reservePostageOperation,
  startChannelLabelVoid,
  transitionPostageOperation,
} from "../../shipments/read-model/postage-operation-authority";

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

  it("tells each order of a package what it paid for postage, with a label given up unless it was refunded", async () => {
    const orders = ["order-1", "order-2", "order-3"].map((externalOrderReference) => ({
      connectionId: "conn_1",
      providerKey: "tcgplayer",
      externalOrderReference,
    }));
    const [lead, member, tested] = orders.map((order) =>
      channelFulfillmentRecordId({ ...order, accountId: "acc_seller" }),
    ) as [string, string, string];
    const seller = { tenantId: "tnt_identity", sellerAccountId: "acc_seller" };
    const buy = async (
      subjectId: string,
      providerMode: string,
      request: object,
      bought: boolean,
      key = subjectId,
      targetKey = "purchase",
    ) => {
      await pool.query(
        `INSERT INTO fulfillment_channel_fulfillment_record_tenant_resolutions
           (channel_fulfillment_record_id, tenant_id, seller_account_id, status, reason_code, resolved_at)
         VALUES ($1,$2,$3,'resolved','accepted',now()) ON CONFLICT DO NOTHING`,
        [subjectId, seller.tenantId, seller.sellerAccountId],
      );
      const { operation } = await reservePostageOperation(pool, {
        ...seller,
        providerName: "easypost",
        providerMode,
        subjectKind: "channel-fulfillment-record",
        subjectId,
        keyDigest: `digest_${key}`,
        requestHash: key,
        targetKey,
        operationKind: "purchase-usps-label",
        request,
      });
      if (!bought) return;
      const claim = (await claimReservedPostageOperation(pool, operation))!;
      await transitionPostageOperation(pool, {
        claim,
        from: "reserved",
        to: "effect-applied",
        providerResult: { postageAmountCents: 501 },
        completedAt: "2026-12-17T00:00:00.000Z",
      });
    };
    await buy(lead, "production", { batch: "batch_db_1", orders: [lead, member], amountCents: 520 }, true);
    await buy(member, "production", { batch: "batch_db_1", combinedInto: lead }, false);
    await buy(tested, "test", { batch: "batch_db_1", orders: [tested], amountCents: 520 }, true);
    const paid = (accountId: string) => readOrderPostage(pool, { tenantId: seller.tenantId, accountId, orders });

    expect(await paid(seller.sellerAccountId)).toEqual([251, 250, null]);
    expect(await paid("acc_other")).toEqual([null, null, null]);

    const purchases = () =>
      findPostageOperationsByDigests(pool, {
        ...seller,
        subjectKind: "channel-fulfillment-record",
        keyDigests: [`digest_${lead}`, `digest_${member}`],
      });
    const purchaseOperationId = (await purchases()).find((row) => row.subject_id === lead)!.operation_id;
    const askVoid = (withoutRefund: boolean) =>
      withPgTransaction(pool, (db) =>
        startChannelLabelVoid(db, {
          tenantId: seller.tenantId,
          request: {
            batch: "batch_db_1",
            purchaseOperationId,
            providerShipmentId: "shp_1",
            recordIds: [lead, member],
            orderReferences: ["order-1", "order-2"],
            requestedBy: { tenantId: seller.tenantId, userId: "usr_seller" },
            withoutRefund,
          },
          now: new Date().toISOString(),
        }),
      );
    const asked = (await askVoid(false))!;
    await transitionPostageOperation(pool, {
      claim: (await claimReservedPostageOperation(pool, asked))!,
      from: "reserved",
      to: "failed-safe",
      closedReason: "provider-refund-rejected",
      completedAt: new Date().toISOString(),
    });
    // The carrier refused: the label is still the seller's until they agree to lose its postage.
    await askVoid(false);
    expect(new Set((await purchases()).map((row) => row.closed_reason))).toEqual(new Set([null]));
    expect((await askVoid(true))!.operation_id).toBe(asked.operation_id);
    expect((await purchases()).map((row) => [row.status, row.closed_reason])).toEqual([
      ["failed-safe", "label-voided"],
      ["failed-safe", "label-voided"],
    ]);
    expect(await askVoid(true)).toBeNull();
    expect(await paid(seller.sellerAccountId)).toEqual([251, 250, null]);
    await buy(lead, "production", { batch: "batch_db_2", orders: [lead], amountCents: 520 }, true, "again");
    expect(await paid(seller.sellerAccountId)).toEqual([752, 250, null]);
    // Postage that came back costs nothing.
    await pool.query("UPDATE fulfillment_postage_label_operations SET status='effect-applied' WHERE operation_id=$1", [
      asked.operation_id,
    ]);
    expect(await paid(seller.sellerAccountId)).toEqual([501, null, null]);
    // One more label for the same order is its own purchase, and is counted once beside the first.
    const another = { batch: "batch_db_3", orders: [lead], amountCents: 520, another: "second-box" };
    await buy(lead, "production", another, true, "another", "purchase:another:labels_1");
    expect(await paid(seller.sellerAccountId)).toEqual([1002, null, null]);
    // Asking for the same purchase again adds nothing.
    await buy(lead, "production", another, false, "another", "purchase:another:labels_1");
    expect(await paid(seller.sellerAccountId)).toEqual([1002, null, null]);
  });

  describe("voiding the label", () => {
    const packageId = "pkg_db_1";
    const memberId = "cfr_db_2";
    const seller = { tenantId: "tnt_identity", sellerAccountId: "acc_seller" };
    const purchaseKey = { ...seller, keyDigest: "digest_purchase" };
    const provider = { providerName: "easypost", providerMode: "test" };
    const at = "2026-12-17T00:00:00.000Z";

    const reserve = async (subjectId: string, keyDigest: string, request: object) => {
      const { operation } = await reservePostageOperation(pool, {
        ...seller,
        ...provider,
        subjectKind: "channel-fulfillment-record",
        subjectId,
        keyDigest,
        requestHash: keyDigest,
        targetKey: "purchase",
        operationKind: "purchase-usps-label",
        request,
      });
      return operation;
    };
    /** A package holding two orders, with one bought label. */
    const buy = async () => {
      for (const id of [packageId, memberId])
        await pool.query(
          `INSERT INTO fulfillment_channel_fulfillment_record_tenant_resolutions
             (channel_fulfillment_record_id, tenant_id, seller_account_id, status, reason_code, resolved_at)
           VALUES ($1,$2,$3,'resolved','accepted',now())`,
          [id, seller.tenantId, seller.sellerAccountId],
        );
      const purchase = await reserve(packageId, purchaseKey.keyDigest, { batch: "batch_db_1" });
      const claim = (await claimReservedPostageOperation(pool, purchase))!;
      await transitionPostageOperation(pool, {
        claim,
        from: "reserved",
        to: "effect-applied",
        providerShipmentId: "shp_1",
        completedAt: at,
      });
      await reserve(memberId, "digest_member", { batch: "batch_db_1", combinedInto: packageId });
      return purchase.operation_id;
    };
    const startVoid = (purchaseOperationId: string) =>
      withPgTransaction(pool, (db) =>
        startChannelLabelVoid(db, {
          tenantId: seller.tenantId,
          request: {
            batch: "batch_db_1",
            purchaseOperationId,
            providerShipmentId: "shp_1",
            recordIds: [packageId, memberId],
            orderReferences: ["order-1", "order-2"],
            requestedBy: { tenantId: seller.tenantId, userId: "usr_seller" },
          },
          now: new Date().toISOString(),
        }),
      );

    it("lets a package ship or its label be voided, never both, when both are asked for at once", async () => {
      const purchaseId = await buy();
      const store = createPostgresEventStore({ pool });
      const dispatched = packageDispatchedEvent(packAllChannelPackage(packageFixture(), at), {
        batchId: "batch_db_1",
        at,
        packageVersion: 1,
        attemptKey: "attempt_db_1",
      }).event;
      // Chained here, so the void runs outside the shipment's transaction, as another request would.
      let shipping!: () => void;
      const voiding = new Promise<void>((resolve) => (shipping = resolve)).then(() => startVoid(purchaseId));
      await withPgTransaction(pool, async (db) => {
        expect(await lockShippableChannelLabel(db, purchaseKey)).toBe(true);
        shipping();
        await vi.waitFor(
          async () => {
            // A transaction keeps the activity it read first.
            await db.query("SELECT pg_stat_clear_snapshot()");
            const { rows } = await db.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
            );
            expect(rows).toHaveLength(1);
          },
          { timeout: 20_000, interval: 50 },
        );
        await store.appendToStreamsInTransaction(db, [
          {
            streamId: channelPackageStream(packageId),
            expectedVersion: "no_stream",
            wakeSourceContextName: "fulfillment",
            context,
            events: [dispatched],
          },
        ]);
      });
      // The void waited for the shipment, then saw it.
      expect(await voiding).toBeNull();
      expect(await listOpenChannelLabelVoids(pool, { ...provider, limit: 10 })).toEqual([]);
    });

    it("voids another label of an order unless that label's own package shipped", async () => {
      const firstId = await buy();
      // One more label for the same order ships as a package of its own, which its purchase names.
      const { operation, targetConflict } = await reservePostageOperation(pool, {
        ...seller,
        ...provider,
        subjectKind: "channel-fulfillment-record",
        subjectId: packageId,
        keyDigest: "digest_another",
        requestHash: "digest_another",
        targetKey: "purchase:another:labels_1",
        operationKind: "purchase-usps-label",
        request: { batch: "batch_db_2", packageId: "cfp_db_2", another: "second-box" },
      });
      expect(targetConflict).toBe(false);
      await transitionPostageOperation(pool, {
        claim: (await claimReservedPostageOperation(pool, operation))!,
        from: "reserved",
        to: "effect-applied",
        providerShipmentId: "shp_2",
        completedAt: at,
      });
      // A second purchase made from the same labels is refused, and the same one sent again is itself.
      const rival = await reservePostageOperation(pool, {
        ...seller,
        ...provider,
        subjectKind: "channel-fulfillment-record",
        subjectId: packageId,
        keyDigest: "digest_rival",
        requestHash: "digest_rival",
        targetKey: "purchase:another:labels_1",
        operationKind: "purchase-usps-label",
        request: { batch: "batch_db_3", packageId: "cfp_db_3", another: "second-box" },
      });
      expect(rival).toMatchObject({ targetConflict: true, operation: { status: "failed-safe" } });

      const store = createPostgresEventStore({ pool });
      await store.appendToStream({
        streamId: channelPackageStream("cfp_db_2"),
        expectedVersion: "no_stream",
        wakeSourceContextName: "fulfillment",
        context,
        events: [{ eventType: "fulfillment.channel-package.dispatched", payload: {} } as never],
      });
      // The second box left, so its label is spent. The order's first label did not, and can be given back.
      expect(await startVoid(operation.operation_id)).toBeNull();
      expect(await startVoid(firstId)).toMatchObject({ operation_kind: "void-label", status: "reserved" });
    });

    /** A purchase recorded to replace a bought label, not yet sent to the carrier. */
    const replacing = async (replaces: string) => {
      const { operation, targetConflict } = await reservePostageOperation(pool, {
        ...seller,
        ...provider,
        subjectKind: "channel-fulfillment-record",
        subjectId: packageId,
        keyDigest: "digest_replacement",
        requestHash: "digest_replacement",
        targetKey: "purchase:another:labels_1",
        operationKind: "purchase-usps-label",
        request: { batch: "batch_db_2", packageId: "cfp_db_2", another: "replacement", replaces },
      });
      expect(targetConflict).toBe(false);
      return operation;
    };
    const dispatch = (id: string) =>
      createPostgresEventStore({ pool }).appendToStream({
        streamId: channelPackageStream(id),
        expectedVersion: "no_stream",
        wakeSourceContextName: "fulfillment",
        context,
        events: [{ eventType: "fulfillment.channel-package.dispatched", payload: {} } as never],
      });

    it("does not ship a label from the moment a purchase is recorded to replace it, until that purchase closes without buying", async () => {
      const firstId = await buy();
      const shippable = () => withPgTransaction(pool, (db) => lockShippableChannelLabel(db, purchaseKey));
      expect(await shippable()).toBe(true);

      const replacement = await replacing(firstId);
      // Recorded and not sent yet: nobody knows whether there will be a second label.
      expect(await shippable()).toBe(false);
      const claim = (await claimReservedPostageOperation(pool, replacement))!;
      expect(await shippable()).toBe(false);
      // The carrier's answer was lost.
      await transitionPostageOperation(pool, { claim, from: "reserved", to: "ambiguous", providerInvoked: true });
      expect(await shippable()).toBe(false);
      // It turns out nothing was bought, so the first label is the order's label again.
      await transitionPostageOperation(pool, {
        claim,
        from: "ambiguous",
        to: "failed-safe",
        closedReason: "provider-not-found",
        completedAt: at,
      });
      expect(await shippable()).toBe(true);
    });

    it("does not ship a label that a bought replacement stands for", async () => {
      const firstId = await buy();
      const replacement = await replacing(firstId);
      await transitionPostageOperation(pool, {
        claim: (await claimReservedPostageOperation(pool, replacement))!,
        from: "reserved",
        to: "effect-applied",
        providerShipmentId: "shp_2",
        completedAt: at,
      });
      expect(await withPgTransaction(pool, (db) => lockShippableChannelLabel(db, purchaseKey))).toBe(false);
      // The replacement ships as its own package.
      expect(
        await withPgTransaction(pool, (db) =>
          lockShippableChannelLabel(db, { ...seller, keyDigest: "digest_replacement" }),
        ),
      ).toBe(true);
    });

    it("tells a replacement whether the label it replaces still stands unshipped", async () => {
      const firstId = await buy();
      const unshipped = (purchaseOperationId: string) =>
        withPgTransaction(pool, (db) => lockUnshippedChannelLabel(db, { ...seller, purchaseOperationId }));
      expect(await unshipped(firstId)).toBe(true);
      // Another seller's label, or one that is not there, never stands.
      expect(
        await withPgTransaction(pool, (db) =>
          lockUnshippedChannelLabel(db, { ...seller, sellerAccountId: "acc_other", purchaseOperationId: firstId }),
        ),
      ).toBe(false);
      expect(await unshipped("op_missing")).toBe(false);

      // A further label is its own package: the first label leaving does not ship it.
      const second = await replacing(firstId);
      expect(await unshipped(second.operation_id)).toBe(false);
      await transitionPostageOperation(pool, {
        claim: (await claimReservedPostageOperation(pool, second))!,
        from: "reserved",
        to: "effect-applied",
        providerShipmentId: "shp_2",
        completedAt: at,
      });
      expect(await unshipped(second.operation_id)).toBe(true);
      await dispatch(packageId);
      expect(await unshipped(firstId)).toBe(false);
      expect(await unshipped(second.operation_id)).toBe(true);
      await dispatch("cfp_db_2");
      expect(await unshipped(second.operation_id)).toBe(false);
    });

    it("does not let a label that was given up stand for a replacement", async () => {
      const firstId = await buy();
      const operation = (await startVoid(firstId))!;
      await withPgTransaction(pool, async (db) =>
        recordChannelLabelVoided(db, {
          claim: (await claimReservedPostageOperation(db, operation))!,
          refused: true,
          providerResult: { status: "rejected" },
          now: new Date().toISOString(),
        }),
      );
      expect(
        await withPgTransaction(pool, (db) =>
          lockUnshippedChannelLabel(db, { ...seller, purchaseOperationId: firstId }),
        ),
      ).toBe(false);
    });

    it("lets a label ship or be replaced, never both, when both are asked for at once", async () => {
      const firstId = await buy();
      const store = createPostgresEventStore({ pool });
      const dispatched = packageDispatchedEvent(packAllChannelPackage(packageFixture(), at), {
        batchId: "batch_db_1",
        at,
        packageVersion: 1,
        attemptKey: "attempt_db_1",
      }).event;
      // Chained here, so the replacement runs outside the shipment's transaction, as another request would.
      let shipping!: () => void;
      const replaced = new Promise<void>((resolve) => (shipping = resolve)).then(async () => {
        // Recorded after the shipment looked for one, so the shipment goes ahead.
        await replacing(firstId);
        return withPgTransaction(pool, (db) =>
          lockUnshippedChannelLabel(db, { ...seller, purchaseOperationId: firstId }),
        );
      });
      await withPgTransaction(pool, async (db) => {
        expect(await lockShippableChannelLabel(db, purchaseKey)).toBe(true);
        shipping();
        await vi.waitFor(
          async () => {
            // A transaction keeps the activity it read first.
            await db.query("SELECT pg_stat_clear_snapshot()");
            const { rows } = await db.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
            );
            expect(rows).toHaveLength(1);
          },
          { timeout: 20_000, interval: 50 },
        );
        await store.appendToStreamsInTransaction(db, [
          {
            streamId: channelPackageStream(packageId),
            expectedVersion: "no_stream",
            wakeSourceContextName: "fulfillment",
            context,
            events: [dispatched],
          },
        ]);
      });
      // The replacement waited for the shipment, then saw it, and is not bought.
      expect(await replaced).toBe(false);
    });

    it("gives up a label the carrier refuses to refund, with every order it held", async () => {
      const operation = (await startVoid(await buy()))!;
      const claim = (await claimReservedPostageOperation(pool, operation))!;
      const refused = await withPgTransaction(pool, (db) =>
        recordChannelLabelVoided(db, {
          claim,
          refused: true,
          providerResult: { status: "rejected" },
          now: new Date().toISOString(),
        }),
      );
      expect(refused).toMatchObject({ status: "failed-safe", closed_reason: "provider-refund-rejected" });
      expect(refused!.completed_at).not.toBeNull();
      const closed = await findPostageOperationsByDigests(pool, {
        ...seller,
        subjectKind: "channel-fulfillment-record",
        keyDigests: [purchaseKey.keyDigest, "digest_member"],
      });
      expect(closed.map((row) => row.closed_reason)).toEqual(["label-voided", "label-voided"]);
      expect(await withPgTransaction(pool, (db) => lockShippableChannelLabel(db, purchaseKey))).toBe(false);
      await pool.query("UPDATE fulfillment_postage_label_operations SET updated_at=now()-interval '7 hours'");
      expect(await listOpenChannelLabelVoids(pool, { ...provider, limit: 10 })).toEqual([]);
    });

    it("gives up a label with every order it held, once, and lets each be bought again", async () => {
      const purchaseId = await buy();
      const operation = (await startVoid(purchaseId))!;
      expect(operation).toMatchObject({ operation_kind: "void-label", status: "reserved", subject_id: packageId });
      expect((await startVoid(purchaseId))!.operation_id).toBe(operation.operation_id);
      // While the carrier has not answered, the label neither ships nor lets go of its orders.
      const shippable = () => withPgTransaction(pool, (db) => lockShippableChannelLabel(db, purchaseKey));
      expect(await shippable()).toBe(false);

      const open = () => listOpenChannelLabelVoids(pool, { ...provider, limit: 10 });
      const age = (interval: string) =>
        pool.query(
          "UPDATE fulfillment_postage_label_operations SET updated_at=now()-$2::interval WHERE operation_id=$1",
          [operation.operation_id, interval],
        );
      expect(await open()).toEqual([]);
      await age("6 minutes");
      expect((await open()).map((row) => row.operation_id)).toEqual([operation.operation_id]);

      const claim = (await claimReservedPostageOperation(pool, operation))!;
      const record = () =>
        withPgTransaction(pool, (db) =>
          recordChannelLabelVoided(db, {
            claim,
            providerResult: { status: "submitted" },
            now: new Date().toISOString(),
          }),
        );
      expect(await record()).toMatchObject({ status: "provider-succeeded" });
      expect(await record()).toBeNull();
      const closed = await findPostageOperationsByDigests(pool, {
        ...seller,
        subjectKind: "channel-fulfillment-record",
        keyDigests: [purchaseKey.keyDigest, "digest_member"],
      });
      expect(closed.map((row) => [row.status, row.closed_reason])).toEqual([
        ["failed-safe", "label-voided"],
        ["failed-safe", "label-voided"],
      ]);
      expect(await shippable()).toBe(false);
      expect(await startVoid(purchaseId)).toBeNull();
      for (const id of [packageId, memberId])
        expect(await reserve(id, `digest_again_${id}`, { batch: "batch_db_2" })).toMatchObject({ status: "reserved" });

      // A refund the carrier has not decided is asked about again every six hours.
      await age("5 hours");
      expect(await open()).toEqual([]);
      await age("7 hours");
      expect(await open()).toMatchObject([{ status: "provider-succeeded" }]);
    });
  });
});
