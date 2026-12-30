import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
import type { PostageLabelProvider } from "@chase-sets/postage-labels";
import { module as fulfillment } from "../../../index";
import type { ChannelLabelFunding, LabelFundingHold, PostageBatch } from "../api/postage-contract";
import { anotherPurchaseTarget, packageKeyDigest, postageBatchId, purchaseTarget } from "../domain/postage";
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
  giveBackUnchargedChannelLabel,
  listOpenChannelLabelVoids,
  listUnfinishedChannelLabelPurchases,
  lockShippableChannelLabel,
  lockUnshippedChannelLabel,
  recordChannelLabelVoided,
  releasePostageOperationClaim,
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
    expect(await paid("acc_other")).toEqual(["none", "none", "none"]);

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
    // Postage that may still come back is not settled, and once it has, no label stands for the order.
    const refund = (status: string) =>
      pool.query("UPDATE fulfillment_postage_label_operations SET status=$2 WHERE operation_id=$1", [
        asked.operation_id,
        status,
      ]);
    await refund("invoking");
    expect(await paid(seller.sellerAccountId)).toEqual([501, null, null]);
    await refund("effect-applied");
    expect(await paid(seller.sellerAccountId)).toEqual([501, "none", null]);

    // Until a purchase is over, a label may stand for the order, so it is never "none".
    const asked4 = { connectionId: "conn_1", providerKey: "tcgplayer", externalOrderReference: "order-4" };
    const open = channelFulfillmentRecordId({ ...asked4, accountId: seller.sellerAccountId });
    await buy(open, "production", { batch: "batch_db_3", orders: [open], amountCents: 520 }, false);
    const answers: Record<string, unknown> = {};
    for (const status of ["reserved", "invoking", "ambiguous", "provider-succeeded", "failed-safe"]) {
      await pool.query("UPDATE fulfillment_postage_label_operations SET status=$2 WHERE subject_id=$1", [open, status]);
      const read = { tenantId: seller.tenantId, accountId: seller.sellerAccountId, orders: [asked4] };
      [answers[status]] = await readOrderPostage(pool, read);
    }
    expect(answers).toEqual({
      reserved: null,
      invoking: null,
      ambiguous: null,
      "provider-succeeded": null,
      "failed-safe": "none",
    });

    // One more label for the same order is its own purchase, and is counted once beside the first.
    const another = { batch: "batch_db_4", orders: [lead], amountCents: 520, another: "second-box" };
    await buy(lead, "production", another, true, "another", "purchase:another:labels_1");
    expect(await paid(seller.sellerAccountId)).toEqual([1002, "none", null]);
    // Asking for the same purchase again adds nothing.
    await buy(lead, "production", another, false, "another", "purchase:another:labels_1");
    expect(await paid(seller.sellerAccountId)).toEqual([1002, "none", null]);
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

  describe("label purchases no request of the seller's finished", () => {
    // An order's record lives in the tenant its channel was read in; its seller confirms in their own.
    const seller = { tenantId: "tnt_channels_worker", sellerAccountId: "acc_seller" };
    const real = { providerName: "easypost", providerMode: "production" };

    /** One order's label purchase as a request left it. `set` is what the request recorded last. */
    const purchase = async (
      name: string,
      set: string,
      extra: { providerMode?: string; request?: object; keyDigest?: string; targetKey?: string } = {},
    ) => {
      const subjectId = `cfr_${name}`;
      await pool.query(
        `INSERT INTO fulfillment_channel_fulfillment_record_tenant_resolutions
           (channel_fulfillment_record_id, tenant_id, seller_account_id, status, reason_code, resolved_at)
         VALUES ($1,$2,$3,'resolved','accepted',now())`,
        [subjectId, seller.tenantId, seller.sellerAccountId],
      );
      const { operation } = await reservePostageOperation(pool, {
        ...seller,
        ...real,
        ...(extra.providerMode ? { providerMode: extra.providerMode } : {}),
        subjectKind: "channel-fulfillment-record",
        subjectId,
        keyDigest: extra.keyDigest ?? `digest_${name}`,
        requestHash: name,
        targetKey: extra.targetKey ?? purchaseTarget(subjectId, extra.providerMode ?? real.providerMode),
        operationKind: "purchase-usps-label",
        request: extra.request ?? {},
      });
      if (set)
        await pool.query(`UPDATE fulfillment_postage_label_operations SET ${set} WHERE operation_id = $1`, [
          operation.operation_id,
        ]);
      return operation;
    };
    const ago = (interval: string) => `now() - interval '${interval}'`;
    const rows = async () =>
      (
        await pool.query<{ subject_id: string; status: string; claim_token: string | null }>(
          "SELECT subject_id, status, claim_token FROM fulfillment_postage_label_operations ORDER BY subject_id",
        )
      ).rows;

    it("lists only a channel label's purchase left bought, unknown, lapsed, closing or never started, the longest untouched first", async () => {
      const bought = `status = 'provider-succeeded', updated_at = `;
      const unknown = `status = 'ambiguous', updated_at = `;
      const buying = `status = 'invoking', claim_token = 'tok', updated_at = ${ago("8 minutes")}, claim_expires_at = `;
      const closing = `status = 'reserved', closed_reason = 'label-refunded-at-provider', updated_at = `;
      const another = { request: { another: "replacement" } };
      const unstarted = (made: string, touched: string) =>
        `created_at = ${ago(`${made} minutes`)}, updated_at = ${ago(`${touched} minutes`)}`;
      const listed = [
        // Unknown since the day before yesterday, and last asked about seven hours ago.
        await purchase("a", `${unknown}${ago("7 hours")}, created_at = ${ago("2 days")}`),
        // It began to close without a charge days ago, and was last tried ten minutes ago.
        await purchase("r", `${closing}${ago("10 minutes")}, created_at = ${ago("2 days")}`),
        await purchase("b", `${bought}${ago("9 minutes")}`),
        await purchase("c", `${buying}${ago("6 minutes")}`),
        // Another label confirmed 20 minutes ago: its price is too old to buy at.
        await purchase("t", unstarted("20", "7"), another),
        await purchase("d", `${unknown}${ago("6 minutes")}`),
      ].map((operation) => operation.operation_id);
      // Each of these is still someone's to finish, is closed, or is not a channel label's purchase.
      await purchase("e", `${bought}${ago("4 minutes")}`);
      await purchase("f", `${unknown}${ago("4 minutes")}`);
      await purchase("g", `${unknown}${ago("5 hours")}, created_at = ${ago("2 days")}`);
      await purchase("q", `${bought}${ago("5 hours")}, created_at = ${ago("2 days")}`);
      await purchase("s", `${closing}${ago("4 minutes")}`);
      await purchase("h", `${buying}${ago("4 minutes")}`);
      await purchase("i", `${buying}now() + interval '30 seconds'`);
      await purchase("j", `updated_at = ${ago("1 hour")}`);
      await purchase("k", `status = 'effect-applied', updated_at = ${ago("1 hour")}`);
      await purchase("l", `status = 'failed-safe', updated_at = ${ago("1 hour")}`);
      await purchase("m", `${bought}${ago("1 hour")}, operation_kind = 'void-label'`);
      await purchase("n", `${bought}${ago("1 hour")}, subject_kind = 'shipment'`);
      await purchase("o", `${bought}${ago("1 hour")}, provider_name = 'other-carrier'`);
      await purchase("u", unstarted("14", "14"), another);
      await purchase("v", unstarted("20", "4"), another);
      await purchase(
        "w",
        `${unstarted("20", "7")}, claim_token = 'tok', claim_expires_at = now() + interval '30 seconds'`,
        another,
      );
      const tested = await purchase("p", `${bought}${ago("1 hour")}`, { providerMode: "test" });

      const list = async (limit: number, provider = real) =>
        (await listUnfinishedChannelLabelPurchases(pool, { ...provider, limit })).map((row) => row.operation_id);
      expect(await list(50)).toEqual(listed);
      expect(await list(2)).toEqual(listed.slice(0, 2));
      expect(await list(50, { ...real, providerMode: "test" })).toEqual([tested.operation_id]);
    });

    const attempt = "00000000-0000-4000-8000-0000000000a1";
    const batch = postageBatchId(seller.sellerAccountId, attempt);
    /** The seller's confirmation of one parcel for each name, the first one holding the orders of `others` too. */
    const confirmBatch = async (names: readonly string[], others: readonly string[] = []) => {
      await createPostgresEventStore({ pool }).appendToStream({
        streamId: `fulfillment.channel-postage-batch-${batch}`,
        expectedVersion: "no_stream",
        wakeSourceContextName: "fulfillment",
        context,
        events: [
          {
            eventType: "fulfillment.channel-postage-batch.confirmed",
            payload: {
              batch,
              attempt,
              digest: "0".repeat(64),
              recordIds: [...names, ...others].map((name) => `cfr_${name}`),
              separate: [],
              totalCents: 499 * names.length,
              currency: "USD",
              packages: names.map((name, index) => ({
                recordId: `cfr_${name}`,
                externalOrderReference: `order-${index + 1}`,
                tenantId: seller.tenantId,
                version: 1,
                mailpiece: "parcel",
                service: "GroundAdvantage",
                amountCents: 499,
                currency: "USD",
                parcelReasons: [],
                signature: false,
                ...(index === 0 && others.length
                  ? {
                      others: others.map((other, position) => ({
                        recordId: `cfr_${other}`,
                        externalOrderReference: `order-${names.length + position + 1}`,
                        version: 1,
                      })),
                    }
                  : {}),
              })),
            },
          },
        ],
      });
    };
    const label = (name: string) => ({
      ...real,
      providerShipmentId: `shp_${name}`,
      providerLabelId: `pl_${name}`,
      carrierName: "USPS",
      serviceLevel: "GroundAdvantage",
      labelDocumentUrl: `https://labels.chasesets.test/${name}.pdf`,
      trackingIdentifier: `9400${name}`,
      postageAmountCents: 487,
      postageCurrency: "USD",
      purchasedAt: "2026-12-24T12:00:00.000Z",
    });
    /** A purchase of the batch, claimed by the request that started buying it. */
    const started = async (name: string, asked: object = {}) => {
      const subjectId = `cfr_${name}`;
      const operation = await purchase(name, "", {
        request: { batch, subjectId, ...asked },
        keyDigest: packageKeyDigest(batch, subjectId),
      });
      return (await claimReservedPostageOperation(pool, operation))!;
    };

    it("charges a bought label once and only asks the carrier about an unknown one, with two passes at once", async () => {
      await confirmBatch(["bought", "sold", "unsold"]);
      // The carrier sold this one and its request recorded that, then stopped before charging it.
      const bought = await started("bought");
      await transitionPostageOperation(pool, {
        claim: bought,
        from: "reserved",
        to: "provider-succeeded",
        providerInvoked: true,
        providerShipmentId: "shp_bought",
        providerLabelId: "pl_bought",
        trackingIdentifier: label("bought").trackingIdentifier,
        providerResult: label("bought"),
      });
      // These two requests never heard back. The carrier sold one label and not the other.
      for (const name of ["sold", "unsold"]) {
        const claim = await started(name);
        await transitionPostageOperation(pool, {
          claim,
          from: "reserved",
          to: "ambiguous",
          providerInvoked: true,
          providerShipmentId: `shp_${name}`,
          closedReason: "invocation-outcome-unknown",
        });
        await releasePostageOperationClaim(pool, claim);
      }
      const stale = () =>
        pool.query(
          `UPDATE fulfillment_postage_label_operations
              SET updated_at = ${ago("6 minutes")},
                  claim_expires_at = CASE WHEN claim_token IS NULL THEN NULL ELSE ${ago("5 minutes")} END
            WHERE status IN ('provider-succeeded', 'ambiguous')`,
        );

      const charged: LabelFundingHold[] = [];
      const funding = {
        source: async () => ({ kind: "wallet", availableCents: 0, currency: "USD" }),
        reserve: async () => "held",
        settle: async (hold: LabelFundingHold) => void charged.push(hold),
        release: async () => {},
        refund: async () => {},
      } as unknown as ChannelLabelFunding;
      const asked: string[] = [];
      const buys = vi.fn(async () => {
        throw new Error("The pass never buys.");
      });
      const provider = {
        ...real,
        createUspsShipment: buys,
        buyUspsShipment: buys,
        purchaseUspsLabel: buys,
        retrieveUspsShipment: async ({ providerShipmentId }: { providerShipmentId: string }) => {
          asked.push(providerShipmentId);
          return providerShipmentId === "shp_sold" ? label("sold") : null;
        },
      } as unknown as PostageLabelProvider;
      const { postage } = fulfillment.createServices(pool, {
        postageLabelProvider: provider,
        channelLabelFunding: funding,
      }).channelFulfillment;

      // Their own requests may still be finishing them.
      expect(await postage.settlePurchases()).toEqual({ checked: 0, finished: 0, waiting: 0, failed: 0, problems: [] });
      await stale();
      const passes = await Promise.all([postage.settlePurchases(), postage.settlePurchases()]);
      expect(passes.flatMap((pass) => pass.problems)).toEqual([]);
      expect(passes.reduce((total, pass) => total + pass.finished, 0)).toBe(2);
      expect(passes.reduce((total, pass) => total + pass.failed, 0)).toBe(0);
      expect(await rows()).toEqual([
        { subject_id: "cfr_bought", status: "effect-applied", claim_token: expect.any(String) },
        { subject_id: "cfr_sold", status: "effect-applied", claim_token: expect.any(String) },
        { subject_id: "cfr_unsold", status: "ambiguous", claim_token: null },
      ]);
      // Each was charged once, to the seller who confirmed the batch, in the tenant they confirmed it in.
      expect(
        charged.map((hold) => [hold.recordId, hold.sellerAccountId, hold.context.tenantId, hold.amountCents]).sort(),
      ).toEqual([
        ["cfr_bought", "acc_seller", "tnt_identity", 499],
        ["cfr_sold", "acc_seller", "tnt_identity", 499],
      ]);
      expect(charged.map((hold) => hold.context.audit)).toEqual([context.audit, context.audit]);
      expect([...new Set(asked)].sort()).toEqual(["shp_sold", "shp_unsold"]);

      // Nothing is left but the label the carrier has not sold, which is asked about again and never bought.
      expect((await postage.settlePurchases()).checked).toBe(0);
      await stale();
      expect(await postage.settlePurchases()).toEqual({ checked: 1, finished: 0, waiting: 1, failed: 0, problems: [] });
      expect(charged).toHaveLength(2);
      expect(buys).not.toHaveBeenCalled();
      // After a day it is named for whoever watches the worker.
      await pool.query(
        `UPDATE fulfillment_postage_label_operations SET created_at = ${ago("2 days")}, updated_at = ${ago("7 hours")}
          WHERE status = 'ambiguous'`,
      );
      expect((await postage.settlePurchases()).problems).toMatchObject([
        { recordId: "cfr_unsold", sellerAccountId: "acc_seller", status: "ambiguous", problem: "outcome-unknown" },
      ]);
      expect(buys).not.toHaveBeenCalled();
    });

    describe("another label that was confirmed and never started", () => {
      const access = { accountId: seller.sellerAccountId };
      const basis = "1".repeat(64);
      const subjectId = "cfr_more";
      const purchaseKey = packageKeyDigest(batch, subjectId);
      const targetKey = anotherPurchaseTarget(subjectId, real.providerMode, basis);
      const request = { batch, subjectId, another: "replacement", replaces: "op_first", package: {} };

      /** The seller's confirmation of a replacement, made some minutes ago, and what is asked of it. */
      const confirmed = async (minutesAgo: number) => {
        await createPostgresEventStore({ pool }).appendToStream({
          streamId: `fulfillment.channel-postage-batch-${batch}`,
          expectedVersion: "no_stream",
          wakeSourceContextName: "fulfillment",
          context,
          events: [
            {
              eventType: "fulfillment.channel-postage-batch.confirmed-another",
              occurredAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() as never,
              payload: {
                batch,
                attempt,
                digest: "0".repeat(64),
                recordIds: [subjectId],
                separate: [],
                totalCents: 499,
                currency: "USD",
                another: { reason: "replacement", basis, replaces: "op_first" },
                packages: [
                  {
                    recordId: subjectId,
                    externalOrderReference: "order-1",
                    tenantId: seller.tenantId,
                    version: 1,
                    mailpiece: "parcel",
                    service: "GroundAdvantage",
                    amountCents: 499,
                    currency: "USD",
                    parcelReasons: [],
                    signature: false,
                    packageId: "cfp_more",
                  },
                ],
              },
            },
          ],
        });
        const release = vi.fn(async (_hold: LabelFundingHold): Promise<void> => {});
        const buys = vi.fn(async () => {
          throw new Error("Nothing is bought.");
        });
        const { postage } = fulfillment.createServices(pool, {
          postageLabelProvider: {
            ...real,
            createUspsShipment: buys,
            buyUspsShipment: buys,
            purchaseUspsLabel: buys,
            retrieveUspsShipment: buys,
          } as unknown as PostageLabelProvider,
          channelLabelFunding: {
            source: async () => ({ kind: "wallet", availableCents: 0, currency: "USD" }),
            reserve: async () => "held",
            settle: async () => {},
            release,
            refund: async () => {},
          } as unknown as ChannelLabelFunding,
        }).channelFulfillment;
        const drop = async () => (await postage.drop(access, context, attempt)) as PostageBatch;
        return { postage, drop, release, buys };
      };
      /** The purchase as a request records it before it starts. */
      const recorded = (set = "") => purchase("more", set, { request, keyDigest: purchaseKey, targetKey });
      const purchases = async () =>
        (
          await pool.query<{ operation_id: string; status: string; closed_reason: string | null; claimed: boolean }>(
            `SELECT operation_id, status, closed_reason, claim_token IS NOT NULL AND status = 'reserved' AS claimed
               FROM fulfillment_postage_label_operations ORDER BY created_at, operation_id`,
          )
        ).rows;
      const dropped = { status: "failed-safe", closed_reason: "seller-dropped" };

      it("is dropped for good, whether or not its purchase was recorded, and lets go of the order", async () => {
        await pool.query(
          `INSERT INTO fulfillment_channel_fulfillment_record_tenant_resolutions
             (channel_fulfillment_record_id, tenant_id, seller_account_id, status, reason_code, resolved_at)
           VALUES ($1,$2,$3,'resolved','accepted',now())`,
          [subjectId, seller.tenantId, seller.sellerAccountId],
        );
        const { postage, drop, buys } = await confirmed(1);
        expect(await drop()).toMatchObject({
          done: true,
          packages: [{ state: "not-bought", reason: "dropped" }],
        });
        expect(await purchases()).toMatchObject([dropped]);
        // Sent again, by a page that still shows the confirmation, it finds itself dropped.
        await drop();
        await postage.buy(access, context, { attempt, digest: "0".repeat(64), recordIds: [subjectId] });
        expect(await purchases()).toMatchObject([dropped]);
        expect(buys).not.toHaveBeenCalled();
        // A label confirmed anew, while the order has the same labels, holds the target now.
        const again = await reservePostageOperation(pool, {
          ...seller,
          ...real,
          subjectKind: "channel-fulfillment-record",
          subjectId,
          keyDigest: "digest_again",
          requestHash: "digest_again",
          targetKey,
          operationKind: "purchase-usps-label",
          request,
        });
        expect(again).toMatchObject({ targetConflict: false, operation: { status: "reserved" } });
      });

      it("cannot start once it is dropped, and cannot be dropped once it started", async () => {
        const { drop } = await confirmed(1);
        const operation = await recorded();
        const claim = (await claimReservedPostageOperation(pool, operation))!;
        expect(await drop()).toMatchObject({
          done: false,
          notices: [{ code: "drop-refused" }],
        });
        expect(await purchases()).toMatchObject([{ status: "reserved", closed_reason: null, claimed: true }]);
        // Its request stopped before it asked the carrier for anything, so it is not started after all.
        await releasePostageOperationClaim(pool, claim);
        expect((await drop()).notices).toEqual([]);
        expect(await purchases()).toMatchObject([dropped]);
        expect(await claimReservedPostageOperation(pool, operation)).toBeNull();
      });

      it("is started or dropped, never both, when both are asked for at once", async () => {
        const { drop } = await confirmed(1);
        const operation = await recorded();
        const [claim, state] = await Promise.all([claimReservedPostageOperation(pool, operation), drop()]);
        const refused = Boolean(state.notices.some((notice) => notice.code === "drop-refused"));
        expect(refused).toBe(claim !== null);
        expect(await purchases()).toMatchObject([
          claim ? { status: "reserved", closed_reason: null, claimed: true } : dropped,
        ]);
      });

      it("is closed by the worker once its price is too old, and never bought", async () => {
        const { postage, release, buys } = await confirmed(20);
        const nothing = { checked: 0, finished: 0, waiting: 0, failed: 0, problems: [] };
        const operation = await recorded();
        // Its own request may still be on its way to it.
        expect(await postage.settlePurchases()).toEqual(nothing);
        await pool.query(
          `UPDATE fulfillment_postage_label_operations
              SET created_at = ${ago("20 minutes")}, updated_at = ${ago("20 minutes")}`,
        );
        const passes = await Promise.all([postage.settlePurchases(), postage.settlePurchases()]);
        expect(passes.reduce((total, pass) => total + pass.finished, 0)).toBe(1);
        expect(passes.flatMap((pass) => pass.problems)).toEqual([]);
        expect(await purchases()).toMatchObject([
          { operation_id: operation.operation_id, status: "failed-safe", closed_reason: "review-expired" },
        ]);
        expect(release).toHaveBeenCalledTimes(1);
        expect(await postage.settlePurchases()).toEqual(nothing);
        expect(buys).not.toHaveBeenCalled();
      });
    });

    describe("one the carrier refunded, whose close stopped when the wallet did not answer", () => {
      /** The purchase after that first pass, and services whose wallet answers from now on. */
      const interrupted = async () => {
        await confirmBatch(["refunded"]);
        const claim = await started("refunded");
        await transitionPostageOperation(pool, {
          claim,
          from: "reserved",
          to: "ambiguous",
          providerInvoked: true,
          providerShipmentId: "shp_refunded",
          closedReason: "invocation-outcome-unknown",
        });
        await releasePostageOperationClaim(pool, claim);
        const release = vi.fn(async (_hold: LabelFundingHold): Promise<void> => {});
        const settle = vi.fn(async () => {});
        const buys = vi.fn(async () => {
          throw new Error("Nothing is bought.");
        });
        const { postage } = fulfillment.createServices(pool, {
          postageLabelProvider: {
            ...real,
            createUspsShipment: buys,
            buyUspsShipment: buys,
            purchaseUspsLabel: buys,
            retrieveUspsShipment: async () => ({ ...label("refunded"), refund: "refunded" }),
          } as unknown as PostageLabelProvider,
          channelLabelFunding: {
            source: async () => ({ kind: "wallet", availableCents: 0, currency: "USD" }),
            reserve: async () => "held",
            settle,
            release,
            refund: async () => {},
          } as unknown as ChannelLabelFunding,
        }).channelFulfillment;
        await untouched();
        release.mockRejectedValueOnce(new Error("wallet unavailable"));
        const first = await postage.settlePurchases();
        expect(release).toHaveBeenCalledTimes(1);
        release.mockClear();
        return { postage, release, settle, buys, first };
      };
      /** Lets the pass list it again. Whoever holds it now keeps it. */
      const untouched = () =>
        pool.query(`UPDATE fulfillment_postage_label_operations SET updated_at = ${ago("6 minutes")}`);
      const purchaseNow = async () =>
        (
          await pool.query<{ status: string; closed_reason: string | null }>(
            "SELECT status, closed_reason FROM fulfillment_postage_label_operations",
          )
        ).rows;
      const nothing = { checked: 0, finished: 0, waiting: 0, failed: 0, problems: [] };
      const named = (problem: string) => [expect.objectContaining({ recordId: "cfr_refunded", problem })];

      it("is closed by the next pass, and its hold released once", async () => {
        const { postage, release, settle, buys, first } = await interrupted();
        // It is not said to be closed while it is not.
        expect(first).toEqual({ ...nothing, checked: 1, failed: 1, problems: named("close-unfinished") });
        expect(await purchaseNow()).toEqual([{ status: "reserved", closed_reason: "label-refunded-at-provider" }]);
        expect(await postage.settlePurchases()).toEqual(nothing);

        await untouched();
        const passes = await Promise.all([postage.settlePurchases(), postage.settlePurchases()]);
        expect(passes.reduce((total, pass) => total + pass.finished, 0)).toBe(1);
        expect(passes.flatMap((pass) => pass.problems)).toEqual(named("label-refunded"));
        expect(await purchaseNow()).toEqual([{ status: "failed-safe", closed_reason: "label-refunded-at-provider" }]);
        expect(release).toHaveBeenCalledTimes(1);
        expect(release.mock.calls[0]![0]).toMatchObject({ recordId: "cfr_refunded", sellerAccountId: "acc_seller" });

        await untouched();
        expect(await postage.settlePurchases()).toEqual(nothing);
        expect(release).toHaveBeenCalledTimes(1);
        expect(settle).not.toHaveBeenCalled();
        expect(buys).not.toHaveBeenCalled();
      });

      it.each(["pass", "seller"] as const)("is closed once when the %s has it and the other comes", async (holder) => {
        const { postage, release, settle, buys } = await interrupted();
        const access = { accountId: seller.sellerAccountId };
        const check = () => postage.check(access, context, attempt, "cfr_refunded");
        // The seller's page continues the batch by sending its confirmation again.
        const resume = () =>
          postage.buy(access, context, { attempt, digest: "0".repeat(64), recordIds: ["cfr_refunded"] });
        let answer!: () => void;
        release.mockImplementationOnce(() => new Promise<void>((resolve) => (answer = resolve)));

        await untouched();
        const holding = holder === "pass" ? postage.settlePurchases() : resume();
        await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
        await untouched();
        expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, waiting: 1 });
        await check();
        await resume();
        expect(release).toHaveBeenCalledTimes(1);
        expect(await purchaseNow()).toEqual([{ status: "reserved", closed_reason: "label-refunded-at-provider" }]);

        answer();
        await holding;
        expect(await purchaseNow()).toEqual([{ status: "failed-safe", closed_reason: "label-refunded-at-provider" }]);
        expect((await check())?.packages[0]).toMatchObject({ state: "not-bought", reason: "not-purchased" });
        await resume();
        expect(release).toHaveBeenCalledTimes(1);
        expect(settle).not.toHaveBeenCalled();
        expect(buys).not.toHaveBeenCalled();
      });
    });

    describe("one whose label came without the insurance asked for", () => {
      let warn: ReturnType<typeof vi.spyOn>;
      beforeEach(() => {
        warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      });
      afterEach(() => warn.mockRestore());

      const subjectId = "cfr_bare";
      /** Its purchase, after a request that asked for the insurance and never heard back. */
      const lost = async (name = "bare", others: readonly string[] = []) => {
        await confirmBatch([name], others);
        const claim = await started(name, { insuranceAmount: "600.00" });
        await transitionPostageOperation(pool, {
          claim,
          from: "reserved",
          to: "invoking",
          providerInvoked: true,
          providerShipmentId: "shp_bare",
        });
        return claim;
      };
      const giveBack = (claim: Awaited<ReturnType<typeof lost>>) =>
        withPgTransaction(pool, (db) =>
          giveBackUnchargedChannelLabel(db, {
            claim,
            from: "invoking",
            providerLabelId: "pl_bare",
            closedReason: "label-uninsured",
            request: {
              batch,
              purchaseOperationId: claim.operation_id,
              providerShipmentId: "shp_bare",
              recordIds: [subjectId],
              orderReferences: ["order-1"],
              requestedBy: { tenantId: seller.tenantId, userId: "usr_seller" },
            },
            now: new Date().toISOString(),
          }),
        );
      const operations = async () =>
        (
          await pool.query<{
            operation_kind: string;
            status: string;
            closed_reason: string | null;
            provider_invoked: boolean;
          }>(
            `SELECT operation_kind, status, closed_reason, provider_invoked FROM fulfillment_postage_label_operations
              ORDER BY operation_kind`,
          )
        ).rows;
      const untouched = () =>
        pool.query(
          `UPDATE fulfillment_postage_label_operations
              SET updated_at = ${ago("6 minutes")},
                  claim_expires_at = CASE WHEN claim_token IS NULL THEN NULL ELSE ${ago("6 minutes")} END`,
        );
      const nothing = { checked: 0, finished: 0, waiting: 0, failed: 0, problems: [] };
      // The carrier did sell the label, and its purchase goes on saying so.
      const closed = [
        {
          operation_kind: "purchase-usps-label",
          status: "failed-safe",
          closed_reason: "label-uninsured",
          provider_invoked: true,
        },
        { operation_kind: "void-label", status: "effect-applied", closed_reason: null, provider_invoked: true },
      ];
      const services = (ports: object = {}) => {
        const release = vi.fn(async (_hold: LabelFundingHold): Promise<void> => {});
        const settle = vi.fn(async () => {});
        const refunds = vi.fn(async () => ({ status: "refunded" as const, refundReference: "re_bare" }));
        const reads = vi.fn(async ({ insuranceAmount }: { insuranceAmount?: string | null }) => ({
          ...label("bare"),
          ...(insuranceAmount ? { lacksInsurance: true } : {}),
        }));
        const buys = vi.fn(async () => {
          throw new Error("Nothing is bought.");
        });
        const { postage } = fulfillment.createServices(pool, {
          ...ports,
          postageLabelProvider: {
            ...real,
            createUspsShipment: buys,
            buyUspsShipment: buys,
            purchaseUspsLabel: buys,
            retrieveUspsShipment: reads,
            refundUspsShipment: refunds,
          } as unknown as PostageLabelProvider,
          channelLabelFunding: {
            source: async () => ({ kind: "wallet", availableCents: 0, currency: "USD" }),
            reserve: async () => "held",
            settle,
            release,
            refund: async () => {},
          } as unknown as ChannelLabelFunding,
        }).channelFulfillment;
        return { postage, release, settle, refunds, reads, buys };
      };

      it("is closed uncharged by one of two passes, its hold back once and its refund asked for once", async () => {
        await lost();
        const { postage, release, settle, refunds, buys } = services();
        await untouched();
        const passes = await Promise.all([postage.settlePurchases(), postage.settlePurchases()]);
        expect(passes.reduce((total, pass) => total + pass.finished, 0)).toBe(1);
        expect(await operations()).toEqual(closed);
        expect(release.mock.calls).toMatchObject([[{ recordId: subjectId, sellerAccountId: "acc_seller" }]]);
        expect(refunds).toHaveBeenCalledTimes(1);
        expect(settle).not.toHaveBeenCalled();
        expect(buys).not.toHaveBeenCalled();

        await untouched();
        expect(await postage.settlePurchases()).toEqual(nothing);
        expect(await postage.settleVoids()).toEqual({ checked: 0, failed: 0 });
        // Nothing holds the order now, so it can have another label.
        const again = await reservePostageOperation(pool, {
          ...seller,
          ...real,
          subjectKind: "channel-fulfillment-record",
          subjectId,
          keyDigest: "digest_again",
          requestHash: "digest_again",
          targetKey: purchaseTarget(subjectId, real.providerMode),
          operationKind: "purchase-usps-label",
          request: {},
        });
        expect(again).toMatchObject({ targetConflict: false, operation: { status: "reserved" } });
      });

      it("is finished by later passes when its request stopped right after recording it", async () => {
        const claim = await lost();
        expect(await giveBack(claim)).toMatchObject({ operation_kind: "void-label", status: "reserved" });
        expect(await operations()).toEqual([
          {
            operation_kind: "purchase-usps-label",
            status: "reserved",
            closed_reason: "label-uninsured",
            provider_invoked: true,
          },
          { operation_kind: "void-label", status: "reserved", closed_reason: null, provider_invoked: false },
        ]);
        const { postage, release, settle, refunds, reads, buys } = services();
        // The same claim cannot do it twice, and its request may still be closing it.
        expect(await giveBack(claim)).toBeNull();
        expect(await postage.settlePurchases()).toEqual(nothing);

        await untouched();
        expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, finished: 1 });
        expect(await postage.settleVoids()).toEqual({ checked: 1, failed: 0 });
        expect(await operations()).toEqual(closed);
        expect(release).toHaveBeenCalledTimes(1);
        expect(refunds).toHaveBeenCalledTimes(1);
        for (const unused of [settle, reads, buys]) expect(unused).not.toHaveBeenCalled();
      });

      it.each(["list", "check"] as const)(
        "lets go of its package's other orders at the seller's next %s when nothing followed its close",
        async (next) => {
          const order = (externalOrderReference: string) => ({
            connectionId: "conn_1",
            providerKey: "tcgplayer",
            externalOrderReference,
          });
          const orders = [order("order-1"), order("order-2")];
          const [lead, other] = orders.map((identity) =>
            channelFulfillmentRecordId({ ...identity, accountId: "acc_seller" } as never),
          ) as [string, string];
          const nameOf = (recordId: string) => recordId.slice("cfr_".length);
          await lost(nameOf(lead), [nameOf(other)]);
          await purchase(nameOf(other), "", {
            request: { batch, subjectId: other, combinedInto: lead },
            keyDigest: packageKeyDigest(batch, other),
          });
          for (const [index, recordId] of [lead, other].entries())
            await pool.query(
              `UPDATE fulfillment_channel_fulfillment_record_tenant_resolutions SET pick_summary = $2
                WHERE channel_fulfillment_record_id = $1`,
              [
                recordId,
                {
                  ...orders[index],
                  recordId,
                  packageId: `pkg_${index}`,
                  lines: [{ saleKey: {}, inventoryItemId: "i", catalogItemId: null, productId: null, quantity: 1 }],
                },
              ],
            );
          const { postage, release, settle, refunds } = services({
            channelPickReadyResolver: async () => orders,
            channelPickSaleResolver: async (_: string, asked: readonly unknown[]) => asked.map(() => ({ sku: "s" })),
            channelPickProductResolver: async () => [],
          });
          const held = async () =>
            (
              await pool.query<{ status: string; closed_reason: string | null }>(
                "SELECT status, closed_reason FROM fulfillment_postage_label_operations WHERE subject_id = $1",
                [other],
              )
            ).rows;

          // The pass closes the package's own purchase, and stops there as a request may.
          await untouched();
          expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, finished: 1 });
          expect(await postage.settlePurchases()).toEqual(nothing);
          expect(await held()).toEqual([{ status: "reserved", closed_reason: null }]);

          if (next === "list") expect(await postage.work("acc_seller")).toMatchObject({ readyCount: 2 });
          else await postage.check({ accountId: "acc_seller" }, context, attempt, lead);
          expect(await held()).toEqual([{ status: "failed-safe", closed_reason: "combined-package-not-bought" }]);
          expect(release).toHaveBeenCalledTimes(1);
          expect(refunds).toHaveBeenCalledTimes(1);
          expect(settle).not.toHaveBeenCalled();
          for (const subjectId of [lead, other])
            expect(
              await reservePostageOperation(pool, {
                ...seller,
                ...real,
                subjectKind: "channel-fulfillment-record",
                subjectId,
                keyDigest: `again_${subjectId}`,
                requestHash: "again",
                targetKey: purchaseTarget(subjectId, real.providerMode),
                operationKind: "purchase-usps-label",
                request: {},
              }),
            ).toMatchObject({ targetConflict: false, operation: { status: "reserved" } });
        },
      );

      it("changes nothing once its claim lapsed, or when its refund cannot be recorded", async () => {
        const claim = await lost();
        await pool.query("DELETE FROM fulfillment_channel_fulfillment_record_tenant_resolutions");
        await expect(giveBack(claim)).rejects.toThrow("tenant authority is unavailable");
        const before = [
          { operation_kind: "purchase-usps-label", status: "invoking", closed_reason: null, provider_invoked: true },
        ];
        expect(await operations()).toEqual(before);
        await untouched();
        expect(await giveBack(claim)).toBeNull();
        expect(await operations()).toEqual(before);
      });
    });
  });
});
