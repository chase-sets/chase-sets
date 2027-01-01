import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PostageOperationSubjectKind, PostageProviderWebhookEvent } from "@chase-sets/postage-labels";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  PostageLabelProviderError,
  type PostageLabelProvider,
  type PostageProviderWebhookGateway,
  type UspsShipmentRefund,
} from "@chase-sets/postage-labels";
import { module as fulfillmentModule } from "../../../index";
import { processReturnShipmentTrackingEvent } from "../../return-shipments/api/tracking-ingestion";
import {
  decideFulfillmentShipment,
  evolveFulfillmentShipment,
  initialFulfillmentShipmentState,
  type FulfillmentShipmentCommand,
  type FulfillmentShipmentEvent,
} from "../domain/domain";
import {
  executeFulfillmentMutationAttempt,
  fulfillmentMutationAttemptStreamId,
  ShipmentHistoryPoisonedError,
} from "../domain/mutation-attempt";
import {
  claimPostageOperationForFinalization,
  claimReservedPostageOperation,
  findPostageOperationByDigest,
  listStalePostageOperationLocators,
  recordPostageVoidOperationTerminal,
  reservePostageOperation,
  transitionPostageOperation,
  voidUnusedPurchasedLabel,
  type PostageOperationAuthority,
} from "../read-model/postage-operation-authority";
import { buildFulfillmentShipmentProjectionHandlers } from "../read-model/projection";
import { getBuyerShipment, getSellerShipment } from "../read-model/queries";
import { buildChannelRecordProjectionHandlers } from "../../channel-fulfillment/read-model/projection";
import { createFulfillmentShipmentRuntime } from "./runtime";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = adminDatabaseUrl ? describe : describe.skip;

describeDb("Shipment mutation authority (issue #7171)", () => {
  let pool: PgTransactionalPool;
  const context = {
    tenantId: "tnt_1",
    audit: { performedByUserId: "usr_1", forAccountId: "acc_seller" },
  } as EventStoreContext;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["fulfillment"], "fulfillment_7171");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillmentModule, pool);
    await pool.query(
      `INSERT INTO fulfillment_shipment_pages (
         shipment_id, tenant_id, order_id, buyer_account_id, seller_account_id, shipping_option,
         status, package_status, created_at, updated_at
       ) VALUES ('shp_7171','tnt_1','ord_1','acc_buyer','acc_seller','standard','awaiting-label','packed',now(),now())`,
    );
    await pool.query(
      `INSERT INTO fulfillment_shipment_tenant_resolutions
       (shipment_id, tenant_id, seller_account_id, status, reason_code, resolved_at)
       VALUES ('shp_7171','tnt_1','acc_seller','resolved','authoritative-history',now())`,
    );
  });
  afterAll(async () => closeMultiContextTestPools({ fulfillment: pool }));

  function reserve(keyDigest: string, targetKey = "purchase:shp_7171:initial") {
    return reservePostageOperation(pool, {
      tenantId: "tnt_1",
      sellerAccountId: "acc_seller",
      subjectKind: "shipment",
      subjectId: "shp_7171",
      keyDigest,
      requestHash: `request-${keyDigest}`,
      targetKey,
      operationKind: "purchase-usps-label",
      providerName: "fake-postage",
      providerMode: "test",
      request: { serviceLevel: "USPS_GROUND_ADVANTAGE" },
    });
  }

  async function atomicHarness(shipmentId: string) {
    const eventStore = createPostgresEventStore({ pool });
    const aggregate = createAggregateCommandHandler({
      eventStore,
      codec: createPassthroughDomainEventCodec<FulfillmentShipmentEvent>(),
      initialState: () => initialFulfillmentShipmentState,
      evolve: evolveFulfillmentShipment,
      decide: decideFulfillmentShipment,
    });
    await aggregate.commandHandler({
      streamId: `fulfillment.shipment-${shipmentId}`,
      context,
      command: {
        type: "CreateShipment",
        shipmentId: shipmentId as never,
        orderId: `ord_${shipmentId}` as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot: {
          name: "Buyer",
          line1: "2 Main",
          city: "Chicago",
          state: "IL",
          postalCode: "60601",
          country: "US",
        },
        shippingOriginSnapshot: {
          name: "Seller",
          line1: "1 Main",
          city: "Austin",
          state: "TX",
          postalCode: "78701",
          country: "US",
        },
        lines: [
          {
            lineId: `spl_${shipmentId}` as never,
            orderLineId: `oli_${shipmentId}`,
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: "2026-08-23T00:00:00.000Z",
      },
    });
    return { eventStore, repository: aggregate.repository };
  }

  async function refundProducerHarness(webhookEvents: PostageProviderWebhookGateway) {
    const eventStore = createPostgresEventStore({ pool });
    const runtime = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: {
        loadCheckpoint: async () => 0n as never,
        saveCheckpoint: async () => undefined,
      },
      db: pool,
      postageWebhookGateway: webhookEvents,
    });
    const shipmentId = "shp_7829";
    await runtime.commandHandler({
      streamId: `fulfillment.shipment-${shipmentId}`,
      context,
      command: {
        type: "CreateShipment",
        shipmentId: shipmentId as never,
        orderId: "ord_7829" as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot: {
          name: "Synthetic Buyer",
          line1: "2 Test St",
          city: "Chicago",
          state: "IL",
          postalCode: "60601",
          country: "US",
        },
        shippingOriginSnapshot: {
          name: "Synthetic Seller",
          line1: "1 Test St",
          city: "Austin",
          state: "TX",
          postalCode: "78701",
          country: "US",
        },
        lines: [
          {
            lineId: "spl_7829" as never,
            orderLineId: "oli_7829",
            catalogItemId: "cat_7829",
            productId: "cat_7829::",
            itemTitle: "Synthetic card",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: "2026-09-10T00:00:00.000Z",
      },
    });
    for (const command of [
      { type: "StartShipmentPacking", startedAt: "2026-09-10T00:00:10.000Z" },
      { type: "ConfirmShipmentPackingLine", lineId: "spl_7829", confirmedAt: "2026-09-10T00:00:20.000Z" },
      { type: "PrepareShipmentPackage", packageCount: 1, preparedAt: "2026-09-10T00:00:30.000Z" },
    ] as const) {
      await runtime.commandHandler({
        streamId: `fulfillment.shipment-${shipmentId}`,
        context,
        command: command as never,
      });
    }
    await runtime.commandHandler({
      streamId: `fulfillment.shipment-${shipmentId}`,
      context,
      command: {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: "synthetic_label_A",
        trackingIdentifier: "synthetic_tracking_A",
        postageProviderName: "synthetic-postage",
        postageProviderMode: "test",
        postageProviderShipmentId: "synthetic_shipment_A",
        postageProviderLabelId: "synthetic_label_A",
        postageAmountCents: 499,
        postageCurrency: "USD",
        attachedAt: "2026-09-10T00:01:00.000Z",
      },
    });
    await runtime.commandHandler({
      streamId: `fulfillment.shipment-${shipmentId}`,
      context,
      command: {
        type: "VoidShipmentLabel",
        postageProviderLabelId: "synthetic_label_A",
        refundStatus: "submitted",
        refundReference: "synthetic_refund_A",
        voidedAt: "2026-09-10T00:02:00.000Z",
      },
    });
    await runtime.commandHandler({
      streamId: `fulfillment.shipment-${shipmentId}`,
      context,
      command: {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: "synthetic_label_B",
        trackingIdentifier: "synthetic_tracking_B",
        postageProviderName: "synthetic-postage",
        postageProviderMode: "test",
        postageProviderShipmentId: "synthetic_shipment_B",
        postageProviderLabelId: "synthetic_label_B",
        postageAmountCents: 599,
        postageCurrency: "USD",
        attachedAt: "2026-09-10T00:03:00.000Z",
      },
    });
    await pool.query(
      `INSERT INTO fulfillment_shipment_pages (
          shipment_id, tenant_id, order_id, buyer_account_id, seller_account_id, shipping_option,
          status, package_status, label_status, tracking_identifier, postage_provider_shipment_id,
          postage_provider_label_id, postage_provider_name, postage_provider_mode, created_at, updated_at
        ) VALUES (
          $1,'tnt_1','ord_7829','acc_buyer','acc_seller','standard',
          'label-attached','packed','purchased','synthetic_tracking_B','synthetic_shipment_B',
          'synthetic_label_B','synthetic-postage','test',$2,$3
        )`,
      [shipmentId, "2026-09-10T00:00:00.000Z", "2026-09-10T00:03:00.000Z"],
    );
    await pool.query(
      `INSERT INTO fulfillment_shipment_tenant_resolutions
       (shipment_id, tenant_id, seller_account_id, status, reason_code, resolved_at)
       VALUES ($1,'tnt_1','acc_seller','resolved','authoritative-history',$2)`,
      [shipmentId, "2026-09-10T00:03:00.000Z"],
    );
    const reserved = await reservePostageOperation(pool, {
      tenantId: "tnt_1",
      sellerAccountId: "acc_seller",
      subjectKind: "shipment",
      subjectId: shipmentId,
      keyDigest: "synthetic_void_digest_A",
      requestHash: "synthetic_void_request_A",
      targetKey: `void:${shipmentId}:synthetic_label_A`,
      operationKind: "void-label",
      providerName: "synthetic-postage",
      providerMode: "test",
      request: {
        providerShipmentId: "synthetic_shipment_A",
        providerLabelId: "synthetic_label_A",
        trackingIdentifier: "synthetic_tracking_A",
      },
      now: "2026-09-10T00:02:00.000Z",
    });
    const claim = await claimReservedPostageOperation(pool, reserved.operation);
    const invoking = await transitionPostageOperation(pool, {
      claim: claim!,
      from: "reserved",
      to: "invoking",
      providerInvoked: true,
      now: "2026-09-10T00:02:01.000Z",
    });
    const providerSucceeded = await transitionPostageOperation(pool, {
      claim: claim!,
      from: "invoking",
      to: "provider-succeeded",
      providerInvoked: true,
      providerShipmentId: "synthetic_shipment_A",
      providerLabelId: "synthetic_label_A",
      trackingIdentifier: "synthetic_tracking_A",
      providerResult: {
        refundStatus: "submitted",
        refundReference: "synthetic_refund_A",
        voidedAt: "2026-09-10T00:02:00.000Z",
      },
      now: "2026-09-10T00:02:02.000Z",
    });
    expect(invoking?.status).toBe("invoking");
    expect(providerSucceeded?.status).toBe("provider-succeeded");
    return { eventStore, runtime, shipmentId, operation: providerSucceeded! };
  }

  function executeAtomic(
    harness: Awaited<ReturnType<typeof atomicHarness>>,
    input: Readonly<{ shipmentId: string; attemptId: string; eventStore?: EventStore }>,
  ) {
    return executeFulfillmentMutationAttempt({
      eventStore: input.eventStore ?? harness.eventStore,
      loadShipment: harness.repository.load,
      context,
      mutationAttemptId: input.attemptId,
      subjectKind: "shipment",
      subjectId: input.shipmentId,
      sellerAccountId: "acc_seller",
      commandKind: "start-packing",
      request: {},
      createCommand: () => ({ type: "StartShipmentPacking", startedAt: "2026-08-23T00:01:00.000Z" }),
      successStatus: "packing",
    });
  }

  it("issue-7171-provider-write-ahead-matrix fences invocation before a provider call and makes unknown terminally ambiguous", async () => {
    const operation = (await reserve("digest-a")).operation;
    const claim = await claimReservedPostageOperation(pool, operation, 60_000);
    expect(claim).not.toBeNull();
    const invoking = await transitionPostageOperation(pool, {
      claim: claim!,
      from: "reserved",
      to: "invoking",
      providerInvoked: true,
    });
    expect(invoking).toMatchObject({ status: "invoking", provider_invoked: true, lifecycle_generation: 1 });
    const ambiguous = await transitionPostageOperation(pool, {
      claim: claim!,
      from: "invoking",
      to: "ambiguous",
      providerInvoked: true,
      closedReason: "invocation-outcome-unknown",
    });
    expect(ambiguous).toMatchObject({ status: "ambiguous", closed_reason: "invocation-outcome-unknown" });
    expect(await claimReservedPostageOperation(pool, ambiguous!)).toBeNull();
  });

  it("issue-7171-provider-active-target-fence gives every losing UUID a non-invoking durable conflict receipt", async () => {
    const [left, right] = await Promise.all([reserve("digest-left"), reserve("digest-right")]);
    const winner = [left, right].find((entry) => !entry.targetConflict)!;
    const loser = [left, right].find((entry) => entry.targetConflict)!;
    expect(winner.operation.status).toBe("reserved");
    expect(loser.operation).toMatchObject({
      status: "failed-safe",
      closed_reason: "active-target-conflict",
      provider_invoked: false,
      provider_idempotency_key: null,
    });
    expect(await reserve(loser.operation.key_digest)).toMatchObject({ targetConflict: true, created: false });
  });

  it("postage-subject-tenant-authority refuses absent and quarantined record tenants before provider effects", async () => {
    await pool.query(
      `INSERT INTO fulfillment_channel_fulfillment_record_tenant_resolutions (
         channel_fulfillment_record_id, tenant_id, seller_account_id, status, reason_code, resolved_at
       ) VALUES ('cfr_quarantined', NULL, NULL, 'quarantined', 'projection-identity-mismatch', now())`,
    );
    const providerInvocation = vi.fn(async () => undefined);
    async function attemptRecord(subjectId: string, keyDigest: string) {
      const reservation = await reservePostageOperation(pool, {
        tenantId: "tnt_1",
        sellerAccountId: "acc_seller",
        subjectKind: "channel-fulfillment-record",
        subjectId,
        keyDigest,
        requestHash: keyDigest,
        targetKey: `purchase:${subjectId}:initial`,
        operationKind: "purchase-usps-label",
        providerName: "fake-postage",
        providerMode: "test",
        request: { subjectKind: "channel-fulfillment-record", subjectId },
      });
      if (!reservation.targetConflict) await providerInvocation();
    }

    await expect(attemptRecord("cfr_absent", "absent-key")).rejects.toThrow("tenant authority is unavailable");
    await expect(attemptRecord("cfr_quarantined", "quarantined-key")).rejects.toThrow(
      "tenant authority is unavailable",
    );
    expect(providerInvocation).not.toHaveBeenCalled();
    const operations = await pool.query(
      `SELECT operation_key FROM fulfillment_postage_label_operations
       WHERE subject_kind = 'channel-fulfillment-record'`,
    );
    expect(operations.rows).toEqual([]);
  });

  it("keeps Shipment and Channel Fulfillment Record authority quarantined after any identity conflict", async () => {
    const handlers = {
      ...buildFulfillmentShipmentProjectionHandlers(pool),
      ...buildChannelRecordProjectionHandlers(pool),
    };
    const recordCreated = {
      type: "fulfillment.channel-fulfillment-record.created",
      tenantId: "tnt_1",
      data: {
        channelFulfillmentRecordId: "cfr_projection",
        sellerAccountId: "acc_seller",
        createdAt: "2026-09-10T00:00:00.000Z",
      },
    };
    const shipmentCreated = {
      type: "fulfillment.shipment.created",
      tenantId: "tnt_1",
      data: {
        shipmentId: "shp_projection_authority",
        orderId: "ord_projection_authority",
        buyerAccountId: "acc_buyer",
        sellerAccountId: "acc_seller",
        shippingOption: "standard",
        shippingDestinationSnapshot: {
          name: "Synthetic Buyer",
          line1: "2 Test St",
          city: "Chicago",
          state: "IL",
          postalCode: "60601",
          country: "US",
        },
        shippingOriginSnapshot: {
          name: "Synthetic Seller",
          line1: "1 Test St",
          city: "Austin",
          state: "TX",
          postalCode: "78701",
          country: "US",
        },
        shippingPlanSnapshot: null,
        lines: [],
        createdAt: "2026-09-10T00:00:00.000Z",
      },
    };

    const authorityRows = () =>
      pool.query<{
        subject_kind: PostageOperationSubjectKind;
        subject_id: string;
        tenant_id: string | null;
        seller_account_id: string | null;
        status: string;
        reason_code: string;
      }>(
        `SELECT 'shipment'::text AS subject_kind, shipment_id AS subject_id,
                tenant_id, seller_account_id, status, reason_code
         FROM fulfillment_shipment_tenant_resolutions
         WHERE shipment_id = 'shp_projection_authority'
         UNION ALL
         SELECT 'channel-fulfillment-record'::text, channel_fulfillment_record_id,
                tenant_id, seller_account_id, status, reason_code
         FROM fulfillment_channel_fulfillment_record_tenant_resolutions
         WHERE channel_fulfillment_record_id = 'cfr_projection'
         ORDER BY subject_kind`,
      );

    await handlers["fulfillment.channel-fulfillment-record.created"]!(recordCreated as never);
    await handlers["fulfillment.shipment.created"]!(shipmentCreated as never);
    await handlers["fulfillment.channel-fulfillment-record.created"]!(recordCreated as never);
    await handlers["fulfillment.shipment.created"]!(shipmentCreated as never);
    expect((await authorityRows()).rows).toEqual([
      {
        subject_kind: "channel-fulfillment-record",
        subject_id: "cfr_projection",
        tenant_id: "tnt_1",
        seller_account_id: "acc_seller",
        status: "resolved",
        reason_code: "authoritative-history",
      },
      {
        subject_kind: "shipment",
        subject_id: "shp_projection_authority",
        tenant_id: "tnt_1",
        seller_account_id: "acc_seller",
        status: "resolved",
        reason_code: "authoritative-history",
      },
    ]);

    const conflictingRecord = {
      ...recordCreated,
      tenantId: "tnt_other",
      data: { ...recordCreated.data, sellerAccountId: "acc_other" },
    };
    const conflictingShipment = {
      ...shipmentCreated,
      tenantId: "tnt_other",
      data: { ...shipmentCreated.data, sellerAccountId: "acc_other" },
    };
    for (const event of [conflictingRecord, conflictingRecord]) {
      await handlers["fulfillment.channel-fulfillment-record.created"]!(event as never);
    }
    for (const event of [conflictingShipment, conflictingShipment]) {
      await handlers["fulfillment.shipment.created"]!(event as never);
    }
    await handlers["fulfillment.channel-fulfillment-record.created"]!(recordCreated as never);
    await handlers["fulfillment.shipment.created"]!(shipmentCreated as never);

    expect((await authorityRows()).rows).toEqual([
      {
        subject_kind: "channel-fulfillment-record",
        subject_id: "cfr_projection",
        tenant_id: "tnt_1",
        seller_account_id: "acc_seller",
        status: "quarantined",
        reason_code: "projection-identity-mismatch",
      },
      {
        subject_kind: "shipment",
        subject_id: "shp_projection_authority",
        tenant_id: "tnt_1",
        seller_account_id: "acc_seller",
        status: "quarantined",
        reason_code: "projection-identity-mismatch",
      },
    ]);

    const syntheticProviderEffect = vi.fn(async () => undefined);
    for (const subject of [
      { subjectKind: "shipment" as const, subjectId: "shp_projection_authority" },
      { subjectKind: "channel-fulfillment-record" as const, subjectId: "cfr_projection" },
    ]) {
      for (const identity of [
        { tenantId: "tnt_1", sellerAccountId: "acc_seller", suffix: "original" },
        { tenantId: "tnt_other", sellerAccountId: "acc_other", suffix: "conflict" },
      ]) {
        await expect(
          reservePostageOperation(pool, {
            tenantId: identity.tenantId,
            sellerAccountId: identity.sellerAccountId,
            subjectKind: subject.subjectKind,
            subjectId: subject.subjectId,
            keyDigest: `${subject.subjectKind}-${identity.suffix}`,
            requestHash: `${subject.subjectKind}-${identity.suffix}`,
            targetKey: `purchase:${subject.subjectId}:initial`,
            operationKind: "purchase-usps-label",
            providerName: "synthetic-postage",
            providerMode: "test",
            request: subject,
          }).then(syntheticProviderEffect),
        ).rejects.toThrow("tenant authority is unavailable");
      }
    }
    expect(syntheticProviderEffect).not.toHaveBeenCalled();
    expect(
      (
        await pool.query(
          `SELECT operation_key FROM fulfillment_postage_label_operations
           WHERE subject_id IN ('shp_projection_authority', 'cfr_projection')`,
        )
      ).rows,
    ).toEqual([]);
  });

  it("postage-subject-webhook-resolution resolves shipment and record subjects and quarantines ambiguity", async () => {
    await pool.query(
      `UPDATE fulfillment_shipment_pages
       SET tracking_identifier = 'trk_shipment', postage_provider_shipment_id = 'eps_shipment',
           postage_provider_name = 'fake-postage', postage_provider_mode = 'test'
       WHERE shipment_id = 'shp_7171'`,
    );
    await pool.query(
      `INSERT INTO fulfillment_channel_fulfillment_record_tenant_resolutions (
         channel_fulfillment_record_id, tenant_id, seller_account_id, status, reason_code, resolved_at
       ) VALUES ('cfr_webhook', 'tnt_1', 'acc_seller', 'resolved', 'authoritative-history', now())`,
    );
    await pool.query(
      `INSERT INTO fulfillment_postage_label_operations (
         operation_key, operation_id, operation_kind, subject_kind, subject_id,
         tenant_id, seller_account_id, key_digest, request_hash, target_key,
         provider_name, provider_mode, idempotency_key, status,
         provider_shipment_id, tracking_identifier, created_at, updated_at
       ) VALUES (
         'record-webhook-operation', 'pop_record_webhook', 'purchase-usps-label',
         'channel-fulfillment-record', 'cfr_webhook', 'tnt_1', 'acc_seller',
         'record-webhook-key', 'record-webhook-request', 'purchase:initial',
         'fake-postage', 'test', 'record-webhook-key', 'effect-applied',
         'eps_record', 'trk_record', now(), now()
       )`,
    );
    const shipmentHarness = await atomicHarness("shp_7171");
    const labelled = createFulfillmentShipmentRuntime({
      eventStore: shipmentHarness.eventStore,
      checkpointStore: {} as never,
      db: pool,
    });
    for (const command of [
      { type: "StartShipmentPacking", startedAt: "2026-09-10T00:00:10.000Z" },
      { type: "ConfirmShipmentPackingLine", lineId: "spl_shp_7171", confirmedAt: "2026-09-10T00:00:20.000Z" },
      { type: "PrepareShipmentPackage", packageCount: 1, preparedAt: "2026-09-10T00:00:30.000Z" },
      {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: "label_shipment",
        trackingIdentifier: "trk_shipment",
        postageProviderName: "fake-postage",
        postageProviderMode: "test",
        postageProviderShipmentId: "eps_shipment",
        postageProviderLabelId: "label_shipment",
        postageAmountCents: 499,
        postageCurrency: "USD",
        attachedAt: "2026-09-10T00:00:40.000Z",
      },
      { type: "DispatchShipment", dispatchedAt: "2026-09-10T00:00:50.000Z" },
    ]) {
      await labelled.commandHandler({
        streamId: "fulfillment.shipment-shp_7171",
        context,
        command: command as never,
      });
    }

    async function process(event: PostageProviderWebhookEvent) {
      const services = createFulfillmentShipmentRuntime({
        eventStore: shipmentHarness.eventStore,
        checkpointStore: {} as never,
        db: pool,
        postageWebhookGateway: { processPostageProviderWebhook: async () => event },
      });
      return services.processPostageProviderWebhook(
        { rawBody: "{}", method: "POST", path: "/postage/webhooks", headers: new Headers() },
        context,
      );
    }

    const baseEvent = {
      providerName: "fake-postage",
      providerMode: "test",
      eventKind: "tracking-status",
      providerObjectReference: "tracker",
      status: "in_transit",
      occurredAt: "2026-09-10T01:00:00.000Z",
      payload: {},
    } as const;
    await expect(
      process({
        ...baseEvent,
        providerEventId: "pev_subject_shipment",
        providerShipmentId: "eps_shipment",
        trackingIdentifier: "trk_shipment",
      }),
    ).resolves.toMatchObject({
      status: "recorded",
      subjectKind: "shipment",
      subjectId: "shp_7171",
      shipmentId: "shp_7171",
    });
    await pool.query(
      `INSERT INTO fulfillment_postage_provider_events (
         provider_event_id, provider_name, provider_mode, event_kind, provider_object_reference,
         subject_kind, subject_id, status, occurred_at, received_at, processing_result
       ) VALUES (
         'pev_buyer_unseen_refund', 'fake-postage', 'test', 'refund-status', 'refund',
         'shipment', 'shp_7171', 'refunded', now(), now(), 'recorded'
       )`,
    );
    const page = await pool.query<{ buyer_account_id: string }>(
      `SELECT buyer_account_id FROM fulfillment_shipment_pages WHERE shipment_id = 'shp_7171'`,
    );
    const buyerRead = await getBuyerShipment(pool, "shp_7171", page.rows[0]!.buyer_account_id);
    expect(JSON.parse(JSON.stringify(buyerRead?.postage_provider_events))).toEqual([
      { status: "in_transit", status_detail: null, occurred_at: baseEvent.occurredAt },
    ]);
    await expect(
      process({
        ...baseEvent,
        providerEventId: "pev_subject_record",
        providerShipmentId: "eps_record",
        trackingIdentifier: "trk_record",
      }),
    ).resolves.toMatchObject({
      status: "recorded",
      subjectKind: "channel-fulfillment-record",
      subjectId: "cfr_webhook",
      shipmentId: null,
    });

    await pool.query(
      `UPDATE fulfillment_shipment_pages SET tracking_identifier = 'trk_ambiguous'
       WHERE shipment_id = 'shp_7171'`,
    );
    await pool.query(
      `UPDATE fulfillment_postage_label_operations SET tracking_identifier = 'trk_ambiguous'
       WHERE operation_key = 'record-webhook-operation'`,
    );
    await expect(
      process({
        ...baseEvent,
        providerEventId: "pev_subject_ambiguous",
        providerShipmentId: null,
        trackingIdentifier: "trk_ambiguous",
      }),
    ).resolves.toMatchObject({
      status: "recorded",
      shipmentId: null,
      processingResult: "quarantined",
    });
    const receipts = await pool.query<{
      provider_event_id: string;
      subject_kind: string | null;
      subject_id: string | null;
      processing_result: string;
    }>(
      `SELECT provider_event_id, subject_kind, subject_id, processing_result
       FROM fulfillment_postage_provider_events
       WHERE provider_event_id LIKE 'pev_subject_%'
       ORDER BY provider_event_id`,
    );
    expect(receipts.rows).toEqual([
      {
        provider_event_id: "pev_subject_ambiguous",
        subject_kind: null,
        subject_id: null,
        processing_result: "multiple-authority-matches",
      },
      {
        provider_event_id: "pev_subject_record",
        subject_kind: "channel-fulfillment-record",
        subject_id: "cfr_webhook",
        processing_result: "recorded",
      },
      {
        provider_event_id: "pev_subject_shipment",
        subject_kind: "shipment",
        subject_id: "shp_7171",
        processing_result: "recorded",
      },
    ]);
  });

  it("records unresolved provider events with nullable subjects and unchanged unmatched processing", async () => {
    const eventStore = createPostgresEventStore({ pool });
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: {} as never,
      db: pool,
      postageWebhookGateway: {
        processPostageProviderWebhook: async () => ({
          providerEventId: "pev_unresolved_subject",
          providerName: "fake-postage",
          providerMode: "test",
          eventKind: "provider-event",
          providerObjectReference: "unknown-provider-object",
          providerShipmentId: null,
          trackingIdentifier: null,
          occurredAt: "2026-09-10T02:00:00.000Z",
          payload: {},
        }),
      },
    });

    await expect(
      services.processPostageProviderWebhook(
        { rawBody: "{}", method: "POST", path: "/postage/webhooks", headers: new Headers() },
        context,
      ),
    ).resolves.toMatchObject({ processingResult: "unmatched", subjectKind: null, subjectId: null });
    const receipt = await pool.query(
      `SELECT subject_kind, subject_id, processing_result, handoff_state
       FROM fulfillment_postage_provider_events
       WHERE provider_event_id = 'pev_unresolved_subject'`,
    );
    expect(receipt.rows).toEqual([
      { subject_kind: null, subject_id: null, processing_result: "unmatched", handoff_state: "unmatched" },
    ]);
  });

  it("shipment-label-refund-after-rebuy stores original A, keeps B current, and makes replay/conflict terminal", async () => {
    const refundEvent = (providerEventId: string, status: "refunded" | "rejected") => ({
      providerEventId,
      providerName: "synthetic-postage",
      providerMode: "test" as const,
      eventKind: "refund-status" as const,
      providerObjectReference: "synthetic_refund_A",
      providerShipmentId: "synthetic_shipment_A",
      trackingIdentifier: "synthetic_tracking_A",
      status,
      occurredAt: "2026-09-10T00:04:00.000Z",
      receivedAt: "2026-09-10T00:04:01.000Z",
      payload: { synthetic: true, providerEventId, status },
    });
    const providerEvents = [
      refundEvent("synthetic_event_A_refunded", "refunded"),
      refundEvent("synthetic_event_A_refunded", "refunded"),
      refundEvent("synthetic_event_A_refunded_replay", "refunded"),
      refundEvent("synthetic_event_A_conflict", "rejected"),
    ];
    const harness = await refundProducerHarness({
      processPostageProviderWebhook: async () => providerEvents.shift() ?? null,
    });
    const webhookInput = {
      rawBody: "{}",
      method: "POST",
      path: "/api/fulfillment/provider/postage/webhooks",
      headers: new Headers(),
    };

    await expect(harness.runtime.processPostageProviderWebhook(webhookInput, context)).resolves.toMatchObject({
      status: "recorded",
      processingResult: "refund-resolved-after-rebuy",
    });
    const stream = await harness.eventStore.readStream({
      streamId: `fulfillment.shipment-${harness.shipmentId}`,
    });
    const storedRefunds = stream.filter(
      (event) => event.eventType === "fulfillment.shipment.label-refund-status-recorded",
    );
    expect(storedRefunds).toHaveLength(1);
    expect(toTransportEvent(storedRefunds[0]!)).toMatchObject({
      type: "fulfillment.shipment.label-refund-status-recorded",
      data: {
        shipmentId: harness.shipmentId,
        postageProviderLabelId: "synthetic_label_A",
        refundStatus: "refunded",
        refundReference: "synthetic_refund_A",
        resolvedAt: "2026-09-10T00:04:00.000Z",
      },
    });

    const projection = buildFulfillmentShipmentProjectionHandlers(pool);
    await projection["fulfillment.shipment.label-refund-status-recorded"]!(toTransportEvent(storedRefunds[0]!));
    const currentLabel = await pool.query<{
      status: string;
      label_status: string;
      postage_provider_label_id: string;
      tracking_identifier: string;
    }>(
      `SELECT status, label_status, postage_provider_label_id, tracking_identifier
       FROM fulfillment_shipment_pages WHERE shipment_id = $1`,
      [harness.shipmentId],
    );
    expect(currentLabel.rows).toEqual([
      {
        status: "label-attached",
        label_status: "purchased",
        postage_provider_label_id: "synthetic_label_B",
        tracking_identifier: "synthetic_tracking_B",
      },
    ]);

    await expect(harness.runtime.processPostageProviderWebhook(webhookInput, context)).resolves.toMatchObject({
      status: "duplicate",
      processingResult: "refund-resolved-after-rebuy",
    });
    await expect(harness.runtime.processPostageProviderWebhook(webhookInput, context)).resolves.toMatchObject({
      status: "recorded",
      processingResult: "terminal-refund-status-ignored",
    });
    await expect(harness.runtime.processPostageProviderWebhook(webhookInput, context)).resolves.toMatchObject({
      status: "recorded",
      shipmentId: harness.shipmentId,
      processingResult: "terminal-refund-status-conflict",
    });
    expect(
      (await harness.eventStore.readStream({ streamId: `fulfillment.shipment-${harness.shipmentId}` })).filter(
        (event) => event.eventType === "fulfillment.shipment.label-refund-status-recorded",
      ),
    ).toHaveLength(1);
    const conflictReceipt = await pool.query<{ handoff_state: string; processing_result: string }>(
      `SELECT handoff_state, processing_result FROM fulfillment_postage_provider_events
       WHERE provider_event_id = 'synthetic_event_A_conflict'`,
    );
    expect(conflictReceipt.rows).toEqual([
      { handoff_state: "quarantined", processing_result: "terminal-refund-status-conflict" },
    ]);
  });

  it.each([
    {
      control: "provider mode",
      event: { providerName: "synthetic-postage", providerMode: "production" as const },
    },
    {
      control: "provider name",
      event: { providerName: "other-synthetic-postage", providerMode: "test" as const },
    },
  ])("rejects a late refund whose signed $control differs from the durable void authority", async ({ event }) => {
    const webhookEvent = {
      providerEventId: "synthetic_event_A_wrong_authority",
      ...event,
      eventKind: "refund-status" as const,
      providerObjectReference: "synthetic_refund_A",
      providerShipmentId: "synthetic_shipment_A",
      trackingIdentifier: "synthetic_tracking_A",
      status: "refunded",
      occurredAt: "2026-09-10T00:04:00.000Z",
      receivedAt: "2026-09-10T00:04:01.000Z",
      payload: { synthetic: true, control: "provider-authority-mismatch" },
    };
    const harness = await refundProducerHarness({
      processPostageProviderWebhook: async () => webhookEvent,
    });

    await expect(
      harness.runtime.processPostageProviderWebhook(
        {
          rawBody: "{}",
          method: "POST",
          path: "/api/fulfillment/provider/postage/webhooks",
          headers: new Headers(),
        },
        context,
      ),
    ).resolves.toMatchObject({
      status: "recorded",
      shipmentId: null,
      processingResult: "unmatched",
    });

    const storedPublicRefunds = (
      await harness.eventStore.readStream({ streamId: `fulfillment.shipment-${harness.shipmentId}` })
    )
      .map(toTransportEvent)
      .filter((storedEvent) => storedEvent.type === "fulfillment.shipment.label-refund-status-recorded");
    expect(storedPublicRefunds).toHaveLength(0);
    const receipt = await pool.query<{
      handoff_state: string;
      processing_result: string;
      subject_kind: string | null;
      subject_id: string | null;
    }>(
      `SELECT handoff_state, processing_result, subject_kind, subject_id
       FROM fulfillment_postage_provider_events
       WHERE provider_event_id = $1`,
      [webhookEvent.providerEventId],
    );
    expect(receipt.rows).toEqual([
      { handoff_state: "unmatched", processing_result: "unmatched", subject_kind: null, subject_id: null },
    ]);
  });

  it("leaves a shipment's day-old void to the operation reconciliation and finishes the void sweep", async () => {
    await pool.query(
      `INSERT INTO fulfillment_postage_label_operations (
         operation_key, operation_id, operation_kind, subject_kind, subject_id,
         tenant_id, seller_account_id, key_digest, request_hash, target_key,
         provider_name, provider_mode, idempotency_key, status, created_at, updated_at
       ) VALUES (
         'day-old-void', 'pop_day_old_void', 'void-label', 'shipment', 'shp_7171', 'tnt_1', 'acc_seller',
         'day-old-void', 'day-old-void', 'void:shp_7171:label', 'fake-postage', 'test', 'day-old-void',
         'provider-succeeded', now() - interval '2 days', now() - interval '2 days'
       )`,
    );
    const shipments = createFulfillmentShipmentRuntime({
      eventStore: createPostgresEventStore({ pool }),
      checkpointStore: {} as never,
      db: pool,
    });
    const settleVoids = vi.fn(async () => ({ checked: 2, failed: 0 }));
    const sweeps = fulfillmentModule.workerJobFactories.createFulfillmentPostageLabelVoidReconciliationRunners;
    const [sweep] = sweeps({
      services: { fulfillment: { shipments, channelFulfillment: { postage: { settleVoids } } } },
      controlPlane: {
        claimScheduledRunner: async () => true,
        recordScheduledRunnerCompleted: async () => undefined,
      },
      logger: { info: vi.fn() },
    } as unknown as Parameters<typeof sweeps>[0]);

    await expect(sweep!.runOnce()).resolves.toMatchObject({ processed: 2 });
    expect(settleVoids).toHaveBeenCalledOnce();
    const kept = await pool.query(
      "SELECT status, error_message FROM fulfillment_postage_label_operations WHERE operation_key = 'day-old-void'",
    );
    expect(kept.rows).toEqual([{ status: "provider-succeeded", error_message: null }]);
    const stale = await listStalePostageOperationLocators(pool, { staleBefore: new Date().toISOString() });
    expect(stale.map((locator) => locator.operationId)).toContain("pop_day_old_void");
  });

  describe("a reservation its caller never took to the carrier", () => {
    const shipmentId = "shp_7171";
    const label = {
      providerName: "fake-postage",
      providerMode: "test" as const,
      providerShipmentId: "synthetic_shipment",
      providerLabelId: "synthetic_label",
      providerRateId: "synthetic_rate",
      carrierName: "USPS",
      serviceLevel: "GroundAdvantage",
      labelReference: "synthetic_label",
      labelDocumentUrl: "https://labels.invalid/synthetic.pdf",
      trackingIdentifier: "synthetic_tracking",
      postageAmountCents: 499,
      postageCurrency: "USD",
      purchasedAt: "2026-09-10T00:05:00.000Z",
    };

    async function packedShipment(providerMode: "test" | "production" = "test") {
      const harness = await atomicHarness(shipmentId);
      const provider = {
        providerName: "fake-postage",
        providerMode,
        purchaseUspsLabel: vi.fn(async () => label),
        recoverPurchasedUspsLabel: vi.fn(async (): Promise<typeof label | null> => null),
        voidLabel: vi.fn(async () => ({
          providerName: "fake-postage",
          providerMode,
          refundReference: "synthetic_refund",
          refundStatus: "submitted",
          voidedAt: "2026-09-10T00:06:00.000Z",
        })),
        refundUspsShipment: vi.fn(
          async (_request: Readonly<{ providerShipmentId: string }>): Promise<UspsShipmentRefund> => ({
            status: "submitted",
            refundReference: "synthetic_refund",
          }),
        ),
        readUspsShipmentRefund: vi.fn(
          async (_request: Readonly<{ providerShipmentId: string }>): Promise<UspsShipmentRefund | null> => ({
            status: "submitted",
            refundReference: "synthetic_refund",
          }),
        ),
      };
      const runtime = createFulfillmentShipmentRuntime({
        eventStore: harness.eventStore,
        checkpointStore: {} as never,
        db: pool,
        postageLabelProvider: provider as unknown as PostageLabelProvider,
      });
      const run = async (...commands: readonly FulfillmentShipmentCommand[]) => {
        for (const command of commands) {
          await runtime.commandHandler({ streamId: `fulfillment.shipment-${shipmentId}`, context, command });
        }
      };
      await run(
        { type: "StartShipmentPacking", startedAt: "2026-09-10T00:00:10.000Z" },
        {
          type: "ConfirmShipmentPackingLine",
          lineId: `spl_${shipmentId}` as never,
          confirmedAt: "2026-09-10T00:00:20.000Z",
        },
        { type: "PrepareShipmentPackage", packageCount: 1, preparedAt: "2026-09-10T00:00:30.000Z" },
      );
      const reconcile = async (operationId: string) => {
        const locator = { operationId, tenantId: "tnt_1", subjectKind: "shipment", subjectId: shipmentId } as const;
        const { outcome } = await runtime.reconcilePostageOperationLocator(locator);
        const { rows } = await pool.query<{ status: string; closed_reason: string | null; provider_invoked: boolean }>(
          `SELECT status, closed_reason, provider_invoked FROM fulfillment_postage_label_operations
           WHERE operation_id = $1`,
          [operationId],
        );
        return { outcome, ...rows[0]! };
      };
      return { ...harness, runtime, provider, run, reconcile };
    }

    const attach: FulfillmentShipmentCommand = {
      type: "AttachShipmentLabel",
      shippingMethod: "standard",
      carrierName: label.carrierName,
      labelReference: label.labelReference,
      trackingIdentifier: label.trackingIdentifier,
      postageProviderLabelId: label.providerLabelId,
      postageProviderShipmentId: label.providerShipmentId,
      postageAmountCents: label.postageAmountCents,
      postageCurrency: label.postageCurrency,
      attachedAt: label.purchasedAt,
    };

    async function reservedVoid() {
      const { operation } = await reservePostageOperation(pool, {
        tenantId: "tnt_1",
        sellerAccountId: "acc_seller",
        subjectKind: "shipment",
        subjectId: shipmentId,
        keyDigest: "unanswered-void",
        requestHash: "unanswered-void",
        targetKey: `void:${shipmentId}:${label.providerLabelId}`,
        operationKind: "void-label",
        providerName: "fake-postage",
        providerMode: "test",
        request: {
          providerShipmentId: label.providerShipmentId,
          providerLabelId: label.providerLabelId,
          trackingIdentifier: label.trackingIdentifier,
        },
      });
      return operation.operation_id;
    }

    it("buys the label of a shipment that still waits for one", async () => {
      const { provider, reconcile } = await packedShipment();
      const { operation } = await reserve("still-waiting");
      expect(await reconcile(operation.operation_id)).toEqual({
        outcome: "effect-applied",
        status: "effect-applied",
        closed_reason: null,
        provider_invoked: true,
      });
      expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();
    });

    const moved = {
      name: "Buyer",
      street1: "22 Main",
      city: "Chicago",
      state: "IL",
      postalCode: "60601",
      country: "US",
    };
    const audited = {
      originalSenderSnapshot: { name: "Seller", line1: "1 Main" },
      submittedSenderAddress: { name: "Seller", line1: "1 Main" },
      originalRecipientSnapshot: { name: "Buyer", line1: "2 Main" },
      submittedRecipientAddress: { name: "Buyer", line1: "22 Main" },
      changedSide: "recipient",
      reason: "The buyer moved.",
      actor: "usr_1",
    };

    it("records the changed address of a label its caller never attached", async () => {
      const { repository, reconcile } = await packedShipment();
      const { operation } = await reservePostageOperation(pool, {
        tenantId: "tnt_1",
        sellerAccountId: "acc_seller",
        subjectKind: "shipment",
        subjectId: shipmentId,
        keyDigest: "changed-address",
        requestHash: "changed-address",
        targetKey: `purchase:${shipmentId}:initial`,
        operationKind: "purchase-usps-label",
        providerName: "fake-postage",
        providerMode: "test",
        request: {
          serviceLevel: "USPS_GROUND_ADVANTAGE",
          sender: { ...moved, name: "Seller", street1: "1 Main", city: "Austin", state: "TX", postalCode: "78701" },
          recipient: moved,
          addressOverride: {
            changedSide: "recipient",
            reason: "The buyer moved.",
            actor: "usr_1",
            timestamp: "2026-09-10T00:04:00.000Z",
          },
        },
      });
      expect(await reconcile(operation.operation_id)).toMatchObject({ outcome: "effect-applied" });
      const { state } = await repository.load(`fulfillment.shipment-${shipmentId}`);
      expect(state.addressOverrideAudits).toMatchObject([{ ...audited, timestamp: "2026-09-10T00:04:00.000Z" }]);
    });

    it.each([
      ["recorded", false],
      ["bought but never recorded", true],
    ])("answers the same purchase with a changed address again once it was %s", async (_name, interrupted) => {
      const { eventStore, repository, runtime, provider } = await packedShipment();
      const { state: created } = await repository.load(`fulfillment.shipment-${shipmentId}`);
      await pool.query(
        `UPDATE fulfillment_shipment_pages
         SET shipping_origin_snapshot = $2, shipping_destination_snapshot = $3 WHERE shipment_id = $1`,
        [
          shipmentId,
          JSON.stringify(created.shippingOriginSnapshot),
          JSON.stringify(created.shippingDestinationSnapshot),
        ],
      );
      const purchase = () =>
        runtime.purchaseUspsLabel(
          {
            shipmentId,
            sellerAccountId: "acc_seller",
            mutationAttemptId: "00000000-0000-4000-8000-000000000001",
            serviceLevel: "USPS_GROUND_ADVANTAGE",
            recipient: moved,
            overrideReason: "The buyer moved.",
            package: { lengthInches: 7, widthInches: 5, heightInches: 1, weightOunces: 4 },
          },
          context,
        );
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-09-10T00:04:00.000Z") });
      try {
        if (interrupted) {
          vi.spyOn(eventStore, "appendToStream").mockRejectedValueOnce(new Error("connection lost"));
          await expect(purchase()).rejects.toThrow("connection lost");
        } else {
          await purchase();
        }
        vi.setSystemTime(new Date("2026-09-10T00:04:05.000Z"));
        expect(await purchase()).toMatchObject({ shipmentId, trackingIdentifier: label.trackingIdentifier });
      } finally {
        vi.useRealTimers();
      }
      expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();
      const { state } = await repository.load(`fulfillment.shipment-${shipmentId}`);
      expect(state.addressOverrideAudits).toMatchObject([{ ...audited, timestamp: "2026-09-10T00:04:00.000Z" }]);
    });

    const refusal = new PostageLabelProviderError({
      kind: "capability",
      capability: "usps-service-level",
      message: "USPS service level Express is not available for this shipment.",
      nothingBought: true,
    });

    /** A packed shipment whose seller asks for a label from its page. */
    async function sellerPurchase() {
      const harness = await packedShipment();
      const { repository, runtime } = harness;
      const { state: created } = await repository.load(`fulfillment.shipment-${shipmentId}`);
      await pool.query(
        `UPDATE fulfillment_shipment_pages
         SET shipping_origin_snapshot = $2, shipping_destination_snapshot = $3 WHERE shipment_id = $1`,
        [
          shipmentId,
          JSON.stringify(created.shippingOriginSnapshot),
          JSON.stringify(created.shippingDestinationSnapshot),
        ],
      );
      const purchase = (mutationAttemptId: string, serviceLevel: string) =>
        runtime.purchaseUspsLabel(
          {
            shipmentId,
            sellerAccountId: "acc_seller",
            mutationAttemptId,
            serviceLevel,
            package: { lengthInches: 7, widthInches: 5, heightInches: 1, weightOunces: 4 },
          },
          context,
        );
      return { ...harness, purchase };
    }

    it("lets the seller buy again after the carrier refused before anything was bought", async () => {
      const { repository, provider, purchase } = await sellerPurchase();
      const refused = "00000000-0000-4000-8000-000000000001";
      provider.purchaseUspsLabel.mockRejectedValueOnce(refusal);
      await expect(purchase(refused, "Express")).rejects.toThrow(refusal.message);
      const { rows } = await pool.query(
        `SELECT status, closed_reason, provider_invoked FROM fulfillment_postage_label_operations
         WHERE subject_id = $1`,
        [shipmentId],
      );
      expect(rows).toEqual([
        { status: "failed-safe", closed_reason: "refused-before-buying", provider_invoked: false },
      ]);
      const { state } = await repository.load(`fulfillment.shipment-${shipmentId}`);
      expect(state).toMatchObject({ status: "awaiting-label", labelErrorMessage: refusal.message });

      await expect(purchase(refused, "Express")).rejects.toThrow("Start a new one.");
      expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();
      expect(await purchase("00000000-0000-4000-8000-000000000002", "GroundAdvantage")).toMatchObject({
        trackingIdentifier: label.trackingIdentifier,
      });
    });

    it("holds back another purchase while the first may have bought a label", async () => {
      const { provider, purchase } = await sellerPurchase();
      provider.purchaseUspsLabel.mockRejectedValueOnce(
        new PostageLabelProviderError({ kind: "provider", message: "No answer to the purchase." }),
      );
      await expect(purchase("00000000-0000-4000-8000-000000000001", "GroundAdvantage")).rejects.toThrow(
        "outcome is ambiguous",
      );
      await expect(purchase("00000000-0000-4000-8000-000000000002", "GroundAdvantage")).rejects.toThrow(
        "already owns this label target",
      );
      expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();
      const { rows } = await pool.query(
        `SELECT status, provider_invoked, closed_reason FROM fulfillment_postage_label_operations
         WHERE subject_id = $1 ORDER BY provider_invoked DESC`,
        [shipmentId],
      );
      expect(rows).toEqual([
        { status: "ambiguous", provider_invoked: true, closed_reason: "invocation-outcome-unknown" },
        { status: "failed-safe", provider_invoked: false, closed_reason: "active-target-conflict" },
      ]);
    });

    it("closes a reservation the carrier refuses before anything is bought", async () => {
      const { repository, provider, reconcile } = await packedShipment();
      const { operation } = await reserve("refused");
      provider.purchaseUspsLabel.mockRejectedValueOnce(refusal);
      expect(await reconcile(operation.operation_id)).toEqual({
        outcome: "closed",
        status: "failed-safe",
        closed_reason: "refused-before-buying",
        provider_invoked: false,
      });
      const { state } = await repository.load(`fulfillment.shipment-${shipmentId}`);
      expect(state.labelErrorMessage).toBe(refusal.message);
    });

    /** A purchase whose answer never came, as it stands this many minutes later. */
    async function unanswered(minutes: number) {
      const harness = await packedShipment();
      const { operation } = await reserve("unanswered");
      await pool.query(
        `UPDATE fulfillment_postage_label_operations
         SET status = 'ambiguous', provider_invoked = true, closed_reason = 'invocation-outcome-unknown',
             claim_token = 'lapsed', claim_expires_at = now() - interval '1 minute',
             updated_at = now() - make_interval(mins => $2)
         WHERE operation_id = $1`,
        [operation.operation_id, minutes],
      );
      return { ...harness, operation };
    }

    it("attaches the label of a purchase whose answer never came", async () => {
      const { repository, provider, reconcile, operation } = await unanswered(6);
      const stale = await listStalePostageOperationLocators(pool, {
        staleBefore: new Date(Date.now() - 5 * 60_000).toISOString(),
      });
      expect(stale.map((locator) => locator.operationId)).toEqual([operation.operation_id]);
      provider.recoverPurchasedUspsLabel.mockResolvedValueOnce(label);
      expect(await reconcile(operation.operation_id)).toMatchObject({
        outcome: "effect-applied",
        status: "effect-applied",
        provider_invoked: true,
      });
      expect(provider.recoverPurchasedUspsLabel).toHaveBeenCalledExactlyOnceWith({
        idempotencyKey: operation.provider_idempotency_key,
        insuranceAmount: null,
      });
      expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
      const { state } = await repository.load(`fulfillment.shipment-${shipmentId}`);
      expect(state.trackingIdentifier).toBe(label.trackingIdentifier);
    });

    const stale = async () =>
      (await listStalePostageOperationLocators(pool, { staleBefore: new Date(Date.now() + 1000).toISOString() })).map(
        (locator) => locator.operationId,
      );

    /** Hears from the carrier how the label's refund stands, once for each status. */
    function refundWebhooks(eventStore: EventStore, ...statuses: readonly string[]) {
      const events = statuses.map(
        (status, index): PostageProviderWebhookEvent => ({
          providerEventId: `evt_${index + 1}`,
          providerName: "fake-postage",
          providerMode: "test",
          eventKind: "refund-status",
          providerObjectReference: "synthetic_refund",
          providerShipmentId: label.providerShipmentId,
          trackingIdentifier: label.trackingIdentifier,
          status,
          occurredAt: new Date(Date.now() + 60_000).toISOString(),
          payload: {},
        }),
      );
      const webhooks = createFulfillmentShipmentRuntime({
        eventStore,
        checkpointStore: {} as never,
        db: pool,
        postageWebhookGateway: { processPostageProviderWebhook: async () => events.shift()! },
      });
      return async () => (await webhooks.processPostageProviderWebhook({} as never, context)).processingResult;
    }

    describe("a label found for a shipment that no longer takes one", () => {
      const cancel: readonly FulfillmentShipmentCommand[] = [
        {
          type: "CancelShipment",
          cancelledAt: "2026-09-10T00:01:00.000Z",
          cancellationSignal: {
            orderId: `ord_${shipmentId}` as never,
            origin: "order-cancelled",
            reason: "buyer-cancelled",
          },
        },
        { type: "CancelShipment", cancelledAt: "2026-09-10T00:02:00.000Z" },
      ];
      const attachAnother: FulfillmentShipmentCommand = {
        ...attach,
        labelReference: "another_label",
        trackingIdentifier: "another_tracking",
        postageProviderLabelId: "another_label",
        postageProviderShipmentId: "another_shipment",
      };
      const dispatch: FulfillmentShipmentCommand = {
        type: "DispatchShipment",
        dispatchedAt: "2026-09-10T00:05:30.000Z",
      };

      async function voids() {
        const { rows } = await pool.query<{
          operation_id: string;
          status: string;
          closed_reason: string | null;
          refund: string | null;
        }>(
          `SELECT operation_id, status, closed_reason, provider_result_json->>'refundStatus' AS refund
           FROM fulfillment_postage_label_operations WHERE operation_kind = 'orphan-label-void'`,
        );
        return rows;
      }
      /** A purchase whose label is found after the shipment moved on. */
      async function found(...movedOn: readonly FulfillmentShipmentCommand[]) {
        const harness = await unanswered(6);
        await harness.run(...movedOn);
        harness.provider.recoverPurchasedUspsLabel.mockResolvedValue(label);
        const { version } = await harness.repository.load(`fulfillment.shipment-${shipmentId}`);
        return { ...harness, purchaseId: harness.operation.operation_id, version };
      }

      /** A void the carrier was never heard to answer, as it stands some minutes later. */
      async function openVoid(status: "reserved" | "invoking" | "ambiguous") {
        const harness = await found(...cancel);
        harness.provider.refundUspsShipment.mockRejectedValueOnce(new Error("connection lost"));
        await expect(harness.reconcile(harness.purchaseId)).rejects.toThrow("connection lost");
        harness.provider.refundUspsShipment.mockClear();
        const [open] = await voids();
        await pool.query(
          `UPDATE fulfillment_postage_label_operations
           SET status = $2::text, provider_invoked = $2::text <> 'reserved', updated_at = now() - interval '6 minutes',
               closed_reason = CASE WHEN $2::text = 'ambiguous' THEN 'invocation-outcome-unknown' END,
               claim_token = 'lapsed', claim_expires_at = now() - interval '5 minutes'
           WHERE operation_id = $1`,
          [open!.operation_id, status],
        );
        return { ...harness, voidId: open!.operation_id };
      }

      it.each([
        ["was cancelled", cancel],
        ["has another label", [attachAnother]],
        ["left with another label", [attachAnother, dispatch]],
      ])("asks for the refund once when the shipment %s", async (_name, movedOn) => {
        const { repository, provider, reconcile, purchaseId, version } = await found(...movedOn);
        expect(await reconcile(purchaseId)).toEqual({
          outcome: "closed",
          status: "failed-safe",
          closed_reason: "label-voided",
          provider_invoked: true,
        });
        expect(await voids()).toMatchObject([{ status: "effect-applied", closed_reason: null, refund: "submitted" }]);
        expect(provider.refundUspsShipment).toHaveBeenCalledExactlyOnceWith({
          providerShipmentId: label.providerShipmentId,
        });
        expect(provider.voidLabel).not.toHaveBeenCalled();
        expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
        // Nothing the seller is charged for, or refunded, happened to the shipment.
        expect((await repository.load(`fulfillment.shipment-${shipmentId}`)).version).toBe(version);
        expect(await stale()).toEqual([]);
      });

      it("gives back a label recorded as bought before the shipment moved on", async () => {
        const { provider, reconcile, purchaseId } = await found(...cancel);
        await pool.query(
          `UPDATE fulfillment_postage_label_operations
           SET status = 'provider-succeeded', closed_reason = NULL, provider_result_json = $2,
               provider_shipment_id = $3, provider_label_id = $4, tracking_identifier = $5
           WHERE operation_id = $1`,
          [
            purchaseId,
            JSON.stringify(label),
            label.providerShipmentId,
            label.providerLabelId,
            label.trackingIdentifier,
          ],
        );
        expect(await reconcile(purchaseId)).toMatchObject({ outcome: "closed", closed_reason: "label-voided" });
        expect(await voids()).toMatchObject([{ status: "effect-applied", refund: "submitted" }]);
        expect(provider.recoverPurchasedUspsLabel).not.toHaveBeenCalled();
      });

      it("finishes after a stop before and after the carrier answered", async () => {
        const { provider, reconcile, purchaseId } = await found(...cancel);
        provider.refundUspsShipment.mockRejectedValueOnce(new Error("connection lost"));
        await expect(reconcile(purchaseId)).rejects.toThrow("connection lost");
        const [open] = await voids();
        expect(open).toMatchObject({ status: "reserved", refund: null });
        expect(await stale()).toEqual([open!.operation_id]);

        // Another worker asked and died before it recorded the answer. Its claim still holds.
        await pool.query(
          `UPDATE fulfillment_postage_label_operations
           SET claim_token = 'dead', claim_expires_at = now() + interval '1 minute' WHERE operation_id = $1`,
          [open!.operation_id],
        );
        expect(await reconcile(open!.operation_id)).toMatchObject({ outcome: "pending", status: "reserved" });
        expect(provider.refundUspsShipment).toHaveBeenCalledOnce();
        await pool.query(
          `UPDATE fulfillment_postage_label_operations
           SET claim_expires_at = now() - interval '1 second' WHERE operation_id = $1`,
          [open!.operation_id],
        );
        provider.refundUspsShipment.mockResolvedValueOnce({ status: "refunded", refundReference: "synthetic_refund" });
        expect(await reconcile(open!.operation_id)).toMatchObject({
          outcome: "effect-applied",
          status: "effect-applied",
        });
        expect(await voids()).toMatchObject([{ operation_id: open!.operation_id, refund: "refunded" }]);
        expect(await stale()).toEqual([]);
      });

      // A worker from before these voids sends one the way it sends any other, and can leave it here.
      it("finishes a void whose answer an older worker never recorded", async () => {
        const { provider, reconcile, voidId } = await openVoid("invoking");
        expect(await reconcile(voidId)).toMatchObject({ outcome: "ambiguous", status: "ambiguous" });
        expect(await stale()).toEqual([voidId]);

        provider.refundUspsShipment.mockRejectedValueOnce(new Error("connection lost"));
        await expect(reconcile(voidId)).rejects.toThrow("connection lost");
        expect(await voids()).toMatchObject([{ status: "ambiguous", refund: null }]);
        expect(await stale()).toEqual([voidId]);

        expect(await reconcile(voidId)).toMatchObject({ outcome: "effect-applied", status: "effect-applied" });
        expect(provider.refundUspsShipment).toHaveBeenLastCalledWith({ providerShipmentId: label.providerShipmentId });
        expect(provider.voidLabel).not.toHaveBeenCalled();
        expect(await voids()).toMatchObject([{ operation_id: voidId, refund: "submitted" }]);
        expect(await stale()).toEqual([]);
      });

      /** An open void as a worker with another postage account finds it, untouched for some hours. */
      async function openVoidOfAnotherAccount(
        status: "reserved" | "ambiguous",
        account: Readonly<{ providerName?: string; providerMode?: string }>,
      ) {
        const harness = await openVoid(status);
        const changed = createFulfillmentShipmentRuntime({
          eventStore: harness.eventStore,
          checkpointStore: {} as never,
          db: pool,
          postageLabelProvider: { ...harness.provider, ...account } as unknown as PostageLabelProvider,
        });
        const reconcileAfter = async (hours: number) => {
          await pool.query(
            `UPDATE fulfillment_postage_label_operations SET updated_at = now() - make_interval(hours => $2)
             WHERE operation_id = $1`,
            [harness.voidId, hours],
          );
          return changed.reconcilePostageOperationLocator({
            operationId: harness.voidId,
            tenantId: "tnt_1",
            subjectKind: "shipment",
            subjectId: shipmentId,
          });
        };
        return { ...harness, reconcileAfter };
      }

      it.each([
        ["reserved", { providerMode: "production" }],
        ["ambiguous", { providerName: "another-postage" }],
      ] as const)("closes a %s void when the postage account has changed for good", async (status, account) => {
        const { provider, voidId, reconcileAfter } = await openVoidOfAnotherAccount(status, account);
        expect(await reconcileAfter(47)).toEqual({ outcome: "pending" });
        expect(await voids()).toMatchObject([{ status, refund: null }]);
        // Looking at it does not start the wait again.
        const { rows } = await pool.query(
          `SELECT updated_at < now() - interval '46 hours' AS untouched
           FROM fulfillment_postage_label_operations WHERE operation_id = $1`,
          [voidId],
        );
        expect(rows).toEqual([{ untouched: true }]);

        expect(await reconcileAfter(49)).toEqual({ outcome: "closed" });
        expect(await voids()).toMatchObject([
          { status: "failed-safe", closed_reason: "postage-account-changed", refund: null },
        ]);
        expect(provider.refundUspsShipment).not.toHaveBeenCalled();
        expect(await stale()).toEqual([]);
        const shipment = await getSellerShipment(pool, shipmentId, "acc_seller");
        expect(shipment!.postage_label_operations).toContainEqual(
          expect.objectContaining({ operation_kind: "orphan-label-void", closed_reason: "postage-account-changed" }),
        );
      });

      it("leaves a void to its own postage account when that is back within two days", async () => {
        const { provider, reconcile, voidId, reconcileAfter } = await openVoidOfAnotherAccount("reserved", {
          providerMode: "production",
        });
        expect(await reconcileAfter(47)).toEqual({ outcome: "pending" });
        expect(await reconcile(voidId)).toMatchObject({ outcome: "effect-applied" });
        expect(await voids()).toMatchObject([{ closed_reason: null, refund: "submitted" }]);
        expect(provider.refundUspsShipment).toHaveBeenCalledOnce();
      });

      it("asks once when two workers find it together", async () => {
        const { provider, reconcile, purchaseId } = await found(...cancel);
        provider.refundUspsShipment.mockRejectedValueOnce(new Error("connection lost"));
        const first = await Promise.allSettled([reconcile(purchaseId), reconcile(purchaseId)]);
        expect(first.filter(({ status }) => status === "rejected")).toHaveLength(1);
        expect(provider.refundUspsShipment).toHaveBeenCalledOnce();
        const [open, ...others] = await voids();
        expect(others).toEqual([]);
        await Promise.all([reconcile(open!.operation_id), reconcile(open!.operation_id)]);
        expect(provider.refundUspsShipment).toHaveBeenCalledTimes(2);
        expect(await voids()).toMatchObject([{ status: "effect-applied" }]);
      });

      it("shows the seller a refund the carrier refuses", async () => {
        const { provider, reconcile, purchaseId } = await found(...cancel);
        provider.refundUspsShipment.mockResolvedValueOnce({ status: "rejected", refundReference: null });
        await reconcile(purchaseId);
        expect(await voids()).toMatchObject([
          { status: "failed-safe", closed_reason: "provider-refund-rejected", refund: "rejected" },
        ]);
        expect(await stale()).toEqual([]);
        const shipment = await getSellerShipment(pool, shipmentId, "acc_seller");
        expect(
          shipment!.postage_label_operations.map(({ operation_kind, refund_status }) => [
            operation_kind,
            refund_status,
          ]),
        ).toEqual([
          ["orphan-label-void", "rejected"],
          ["purchase-usps-label", null],
        ]);
      });

      it.each([
        ["uses", [attach]],
        [
          "uses under another label id and tracking",
          [{ ...attach, postageProviderLabelId: "renamed_label", trackingIdentifier: "renamed_tracking" }],
        ],
        [
          "had and voided",
          [
            attach,
            {
              type: "VoidShipmentLabel",
              postageProviderLabelId: label.providerLabelId,
              refundStatus: "submitted",
              voidedAt: "2026-09-10T00:06:00.000Z",
            },
          ],
        ],
      ] satisfies [string, FulfillmentShipmentCommand[]][])(
        "leaves alone a label the shipment %s",
        async (_name, movedOn) => {
          const { repository, provider, reconcile, purchaseId, version } = await found(...movedOn);
          expect(await reconcile(purchaseId)).toMatchObject({ outcome: "effect-applied", status: "effect-applied" });
          expect(await voids()).toEqual([]);
          expect(provider.refundUspsShipment).not.toHaveBeenCalled();
          expect((await repository.load(`fulfillment.shipment-${shipmentId}`)).version).toBe(version);
        },
      );

      it("leaves the label and its later refund to a shipment that uses it after all", async () => {
        const { eventStore, repository, provider, run, reconcile } = await packedShipment();
        const { operation } = await reservePostageOperation(pool, {
          tenantId: "tnt_1",
          sellerAccountId: "acc_seller",
          subjectKind: "shipment",
          subjectId: shipmentId,
          keyDigest: "unused-label",
          requestHash: "unused-label",
          targetKey: `void:${label.providerShipmentId}`,
          operationKind: "orphan-label-void",
          providerName: "fake-postage",
          providerMode: "test",
          request: {
            providerShipmentId: label.providerShipmentId,
            providerLabelId: label.providerLabelId,
            trackingIdentifier: label.trackingIdentifier,
          },
        });
        await run(attach);
        expect(await reconcile(operation.operation_id)).toEqual({
          outcome: "closed",
          status: "failed-safe",
          closed_reason: "label-in-use",
          provider_invoked: false,
        });
        expect(provider.refundUspsShipment).not.toHaveBeenCalled();

        // The seller voids the label from the shipment, and the carrier agrees.
        await run({
          type: "VoidShipmentLabel",
          postageProviderLabelId: label.providerLabelId,
          refundStatus: "submitted",
          voidedAt: "2026-09-10T00:06:00.000Z",
        });
        await pool.query(
          `UPDATE fulfillment_shipment_pages
           SET label_status = 'void-requested', postage_provider_name = 'fake-postage', postage_provider_mode = 'test',
               postage_provider_shipment_id = $2, postage_provider_label_id = $3, tracking_identifier = $4
           WHERE shipment_id = $1`,
          [shipmentId, label.providerShipmentId, label.providerLabelId, label.trackingIdentifier],
        );
        expect(await refundWebhooks(eventStore, "refunded")()).toBe("refund-refunded");
        const { state } = await repository.load(`fulfillment.shipment-${shipmentId}`);
        expect(state.labelStatus).toBe("voided");
        expect(await voids()).toMatchObject([{ status: "failed-safe", closed_reason: "label-in-use", refund: null }]);
      });

      it("tells the seller who asks for the same purchase again", async () => {
        const { provider, purchase, run, reconcile } = await sellerPurchase();
        const attempt = "00000000-0000-4000-8000-000000000001";
        provider.purchaseUspsLabel.mockRejectedValueOnce(new Error("connection lost"));
        await expect(purchase(attempt, "GroundAdvantage")).rejects.toThrow("outcome is ambiguous");
        await run(...cancel);
        const { rows } = await pool.query<{ operation_id: string }>(
          `UPDATE fulfillment_postage_label_operations
           SET status = 'provider-succeeded', provider_result_json = $1, claim_expires_at = now() - interval '1 minute'
           RETURNING operation_id`,
          [JSON.stringify(label)],
        );
        await expect(purchase(attempt, "GroundAdvantage")).rejects.toThrow("no longer needs");
        await reconcile(rows[0]!.operation_id);
        await expect(purchase(attempt, "GroundAdvantage")).rejects.toThrow("no longer needs");
        expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();
        expect(provider.refundUspsShipment).toHaveBeenCalledOnce();
      });

      it("gives nothing back that a repeated request attached meanwhile", async () => {
        const { eventStore, provider, purchase } = await sellerPurchase();
        const attempt = "00000000-0000-4000-8000-000000000001";
        provider.purchaseUspsLabel.mockRejectedValueOnce(new Error("connection lost"));
        await expect(purchase(attempt, "GroundAdvantage")).rejects.toThrow("outcome is ambiguous");
        const { rows } = await pool.query<PostageOperationAuthority>(
          `UPDATE fulfillment_postage_label_operations
           SET status = 'provider-succeeded', provider_result_json = $1, claim_expires_at = now() - interval '1 minute'
           RETURNING *`,
          [JSON.stringify(label)],
        );
        const claim = await claimPostageOperationForFinalization(pool, rows[0]!);
        const giveBack = () =>
          voidUnusedPurchasedLabel(pool, {
            claim: claim!,
            request: { purchaseOperationId: claim!.operation_id, ...label },
          });
        // The other worker tries while the repeated request attaches the label, and again after it.
        const append = eventStore.appendToStream.bind(eventStore);
        const during: unknown[] = [];
        vi.spyOn(eventStore, "appendToStream").mockImplementationOnce(async (...attached) => {
          during.push(await giveBack());
          return append(...attached);
        });
        expect(await purchase(attempt, "GroundAdvantage")).toMatchObject({
          trackingIdentifier: label.trackingIdentifier,
        });
        expect(during).toEqual([null]);
        expect(await giveBack()).toBeNull();
        expect(await voids()).toEqual([]);
      });

      it("records what the carrier decides later, and nothing on the shipment", async () => {
        const { eventStore, repository, reconcile, purchaseId, version } = await found(...cancel);
        await reconcile(purchaseId);
        const receive = refundWebhooks(eventStore, "refunded", "refunded", "rejected");
        expect(await receive()).toBe("refund-refunded");
        expect(await voids()).toMatchObject([{ status: "effect-applied", refund: "refunded" }]);
        expect(await receive()).toBe("terminal-refund-status-ignored");
        expect(await receive()).toBe("terminal-refund-status-conflict");
        expect(await voids()).toMatchObject([{ status: "effect-applied", refund: "refunded" }]);
        expect((await repository.load(`fulfillment.shipment-${shipmentId}`)).version).toBe(version);
      });

      it("records what the carrier decides about a void that was given back for another try", async () => {
        const { eventStore, provider, reconcile, voidId } = await openVoid("reserved");
        provider.refundUspsShipment.mockRejectedValueOnce(new Error("connection lost"));
        await expect(reconcile(voidId)).rejects.toThrow("connection lost");
        expect(await refundWebhooks(eventStore, "refunded")()).toBe("refund-refunded");
        expect(await voids()).toMatchObject([{ status: "effect-applied", refund: "refunded" }]);
      });
    });

    it("keeps a purchase open while its label may still come, then closes it", async () => {
      const early = await unanswered(29);
      expect(await early.reconcile(early.operation.operation_id)).toMatchObject({
        outcome: "ambiguous",
        status: "ambiguous",
      });
      await pool.query(
        `UPDATE fulfillment_postage_label_operations SET updated_at = now() - interval '31 minutes'
         WHERE operation_id = $1`,
        [early.operation.operation_id],
      );
      expect(await early.reconcile(early.operation.operation_id)).toEqual({
        outcome: "closed",
        status: "failed-safe",
        closed_reason: "provider-not-purchased",
        provider_invoked: false,
      });
      expect(early.provider.purchaseUspsLabel).not.toHaveBeenCalled();
      const { state } = await early.repository.load(`fulfillment.shipment-${shipmentId}`);
      expect(state.labelErrorCode).toBe("postage_not_purchased");
      expect((await reserve("another")).targetConflict).toBe(false);
    });

    it("keeps a purchase open when the carrier cannot say or is another account", async () => {
      const unreachable = await unanswered(31);
      unreachable.provider.recoverPurchasedUspsLabel.mockRejectedValueOnce(new Error("connection lost"));
      const { operation_id: operationId } = unreachable.operation;
      await expect(unreachable.reconcile(operationId)).rejects.toThrow("connection lost");
      const live = createFulfillmentShipmentRuntime({
        eventStore: unreachable.eventStore,
        checkpointStore: {} as never,
        db: pool,
        postageLabelProvider: {
          ...unreachable.provider,
          providerMode: "production",
        } as unknown as PostageLabelProvider,
      });
      expect(
        await live.reconcilePostageOperationLocator({
          operationId,
          tenantId: "tnt_1",
          subjectKind: "shipment",
          subjectId: shipmentId,
        }),
      ).toEqual({ outcome: "ambiguous" });
      expect(unreachable.provider.recoverPurchasedUspsLabel).toHaveBeenCalledOnce();
      const { rows } = await pool.query(
        "SELECT status FROM fulfillment_postage_label_operations WHERE operation_id = $1",
        [operationId],
      );
      expect(rows).toEqual([{ status: "ambiguous" }]);
    });

    it("buys nothing for a shipment that was cancelled since", async () => {
      const { provider, run, reconcile } = await packedShipment();
      const { operation } = await reserve("cancelled-since");
      await run(
        {
          type: "CancelShipment",
          cancelledAt: "2026-09-10T00:01:00.000Z",
          cancellationSignal: {
            orderId: `ord_${shipmentId}` as never,
            origin: "order-cancelled",
            reason: "buyer-cancelled",
          },
        },
        { type: "CancelShipment", cancelledAt: "2026-09-10T00:02:00.000Z" },
      );
      expect(await reconcile(operation.operation_id)).toEqual({
        outcome: "closed",
        status: "failed-safe",
        closed_reason: "shipment-refuses-postage-operation",
        provider_invoked: false,
      });
      expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
    });

    it("buys nothing for a shipment whose payment was disputed since", async () => {
      const { provider, reconcile } = await packedShipment();
      const { operation } = await reserve("disputed-since");
      await pool.query(
        `INSERT INTO fulfillment_payment_dispute_holds (
           provider_dispute_id, payment_id, order_ids, state, amount, disputed_at, reported_at
         ) VALUES ('dp_1', 'pay_1', $1, 'open', 10, now(), now())`,
        [[`ord_${shipmentId}`]],
      );
      expect(await reconcile(operation.operation_id)).toEqual({
        outcome: "closed",
        status: "failed-safe",
        closed_reason: "payment-disputed",
        provider_invoked: false,
      });
      expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
    });

    it("buys nothing with another postage account than the one it was reserved for", async () => {
      const { provider, reconcile } = await packedShipment("production");
      const { operation } = await reserve("test-reservation");
      expect(await reconcile(operation.operation_id)).toEqual({
        outcome: "closed",
        status: "failed-safe",
        closed_reason: "postage-account-changed",
        provider_invoked: false,
      });
      expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
    });

    it("voids the label of a shipment that has not left", async () => {
      const { provider, run, reconcile } = await packedShipment();
      await run(attach);
      expect(await reconcile(await reservedVoid())).toMatchObject({
        outcome: "effect-applied",
        provider_invoked: true,
      });
      expect(provider.voidLabel).toHaveBeenCalledOnce();
    });

    it("voids no label that was dispatched since", async () => {
      const { provider, run, reconcile } = await packedShipment();
      await run(attach);
      const operationId = await reservedVoid();
      await run({ type: "DispatchShipment", dispatchedAt: "2026-09-10T00:05:30.000Z" });
      expect(await reconcile(operationId)).toEqual({
        outcome: "closed",
        status: "failed-safe",
        closed_reason: "shipment-refuses-postage-operation",
        provider_invoked: false,
      });
      expect(provider.voidLabel).not.toHaveBeenCalled();
    });

    describe("a void whose answer from the carrier was lost", () => {
      async function labelledShipment() {
        const harness = await packedShipment();
        await harness.run(attach);
        await pool.query(
          `UPDATE fulfillment_shipment_pages
           SET status = 'label-attached', label_status = 'purchased', tracking_identifier = $2,
               postage_provider_name = 'fake-postage', postage_provider_mode = 'test',
               postage_provider_shipment_id = $3, postage_provider_label_id = $4
           WHERE shipment_id = $1`,
          [shipmentId, label.trackingIdentifier, label.providerShipmentId, label.providerLabelId],
        );
        /** The shipment as the seller sees it, and its void. */
        const seen = async () => {
          const { state } = await harness.repository.load(`fulfillment.shipment-${shipmentId}`);
          const { rows } = await pool.query<{ status: string; closed_reason: string | null; refund: string | null }>(
            `SELECT status, closed_reason, provider_result_json->>'refundStatus' AS refund
             FROM fulfillment_postage_label_operations WHERE operation_kind = 'void-label'`,
          );
          return { shipment: [state.status, state.labelStatus, state.labelRefundStatus], void: rows[0]! };
        };
        return { ...harness, seen };
      }

      /** The seller's void the carrier was never heard to answer, minutes later, and what the seller still sees. */
      async function lostVoid() {
        const harness = await labelledShipment();
        const voidId = await reservedVoid();
        // A step that stamps the void with the database's clock leaves microseconds on it.
        await pool.query(
          `UPDATE fulfillment_postage_label_operations
           SET status = 'ambiguous', provider_invoked = true, closed_reason = 'invocation-outcome-unknown',
               updated_at = date_trunc('second', now()) - interval '6 minutes' + interval '123456 microseconds'
           WHERE operation_id = $1`,
          [voidId],
        );
        return { ...harness, voidId };
      }

      it("is settled by the reconciliation from what the carrier says, and asks for no second refund", async () => {
        const { provider, reconcile, voidId, seen } = await lostVoid();
        expect(await stale()).toEqual([voidId]);

        provider.refundUspsShipment.mockRejectedValueOnce(new Error("connection lost"));
        await expect(reconcile(voidId)).rejects.toThrow("connection lost");
        expect(await seen()).toMatchObject({
          shipment: ["label-attached", "purchased", null],
          void: { status: "ambiguous", refund: null },
        });
        expect(await stale()).toEqual([voidId]);

        expect(await reconcile(voidId)).toMatchObject({ outcome: "effect-applied", provider_invoked: true });
        // The provider reads how the refund stands before it asks, which the plain void never does.
        expect(provider.refundUspsShipment).toHaveBeenLastCalledWith({ providerShipmentId: label.providerShipmentId });
        expect(provider.voidLabel).not.toHaveBeenCalled();
        expect(await seen()).toEqual({
          shipment: ["awaiting-label", "void-requested", "submitted"],
          void: { status: "effect-applied", closed_reason: "invocation-outcome-unknown", refund: "submitted" },
        });
        expect(await stale()).toEqual([]);
      });

      it("is settled once when two workers find it together", async () => {
        const { provider, reconcile, voidId, seen } = await lostVoid();
        await Promise.all([reconcile(voidId), reconcile(voidId)]);
        expect(provider.refundUspsShipment).toHaveBeenCalledOnce();
        expect(await seen()).toMatchObject({
          shipment: ["awaiting-label", "void-requested", "submitted"],
          void: { status: "effect-applied" },
        });
      });

      it("shows the seller a refund the carrier refused", async () => {
        const { provider, reconcile, voidId, seen } = await lostVoid();
        provider.refundUspsShipment.mockResolvedValueOnce({ status: "rejected", refundReference: null });
        expect(await reconcile(voidId)).toMatchObject({ outcome: "effect-applied" });
        expect(await seen()).toMatchObject({
          shipment: ["label-attached", "void-rejected", "rejected"],
          void: { status: "effect-applied", refund: "rejected" },
        });
      });

      it("is settled by the carrier's refund message when that comes first", async () => {
        const { eventStore, provider, seen } = await lostVoid();
        expect(await refundWebhooks(eventStore, "refunded")()).toBe("refund-refunded");
        expect(await seen()).toEqual({
          shipment: ["awaiting-label", "voided", "refunded"],
          void: { status: "effect-applied", closed_reason: null, refund: "refunded" },
        });
        expect(provider.refundUspsShipment).not.toHaveBeenCalled();
        expect(await stale()).toEqual([]);
      });

      it("is found by the carrier's refund message after the reconciliation gave it back", async () => {
        const { eventStore, provider, reconcile, voidId, seen } = await lostVoid();
        provider.refundUspsShipment.mockRejectedValueOnce(new Error("connection lost"));
        await expect(reconcile(voidId)).rejects.toThrow("connection lost");
        const { rows } = await pool.query<{ claimed: boolean; microseconds: string }>(
          `UPDATE fulfillment_postage_label_operations
           SET updated_at = date_trunc('milliseconds', updated_at) + interval '456 microseconds'
           WHERE operation_id = $1
           RETURNING claim_token IS NOT NULL AS claimed, to_char(updated_at, 'US') AS microseconds`,
          [voidId],
        );
        expect(rows[0]!.claimed).toBe(false);
        expect(rows[0]!.microseconds).toMatch(/456$/);

        expect(await refundWebhooks(eventStore, "rejected")()).toBe("refund-rejected");
        expect(await seen()).toEqual({
          shipment: ["label-attached", "void-rejected", "rejected"],
          void: { status: "failed-safe", closed_reason: "provider-refund-rejected", refund: "rejected" },
        });
        expect(await stale()).toEqual([]);
      });

      it("keeps the label of a shipment that left with it, and records the carrier's decision on the void", async () => {
        const { eventStore, repository, provider, run, reconcile, voidId, seen } = await lostVoid();
        await run({ type: "DispatchShipment", dispatchedAt: "2026-09-10T00:05:30.000Z" });
        await pool.query("UPDATE fulfillment_shipment_pages SET status = 'dispatched' WHERE shipment_id = $1", [
          shipmentId,
        ]);
        const { version } = await repository.load(`fulfillment.shipment-${shipmentId}`);

        expect(await reconcile(voidId)).toEqual({
          outcome: "closed",
          status: "failed-safe",
          closed_reason: "shipment-refuses-postage-operation",
          provider_invoked: true,
        });
        expect(provider.refundUspsShipment).not.toHaveBeenCalled();
        expect(await stale()).toEqual([]);

        expect(await refundWebhooks(eventStore, "rejected")()).toBe("refund-rejected");
        expect(await seen()).toEqual({
          shipment: ["dispatched", "purchased", null],
          void: { status: "failed-safe", closed_reason: "provider-refund-rejected", refund: "rejected" },
        });
        expect((await repository.load(`fulfillment.shipment-${shipmentId}`)).version).toBe(version);
      });

      it("is settled when a stop came between the carrier's message on the shipment and the void", async () => {
        const { provider, run, reconcile, voidId, seen } = await lostVoid();
        await run({
          type: "VoidShipmentLabel",
          postageProviderLabelId: label.providerLabelId,
          refundStatus: "refunded",
          refundReference: "synthetic_refund",
          voidedAt: "2026-09-10T00:07:00.000Z",
        });
        provider.refundUspsShipment.mockResolvedValueOnce({ status: "refunded", refundReference: "synthetic_refund" });
        expect(await reconcile(voidId)).toMatchObject({ outcome: "effect-applied" });
        expect(await seen()).toMatchObject({
          shipment: ["awaiting-label", "voided", "refunded"],
          void: { status: "effect-applied", refund: "refunded" },
        });
      });

      it("puts the carrier's later decision on the shipment once the void is answered", async () => {
        const { eventStore, reconcile, voidId, seen } = await lostVoid();
        await reconcile(voidId);
        await pool.query(
          `UPDATE fulfillment_shipment_pages
           SET status = 'awaiting-label', label_status = 'void-requested', label_refund_status = 'submitted'
           WHERE shipment_id = $1`,
          [shipmentId],
        );
        expect(await refundWebhooks(eventStore, "refunded")()).toBe("refund-refunded");
        expect(await seen()).toMatchObject({
          shipment: ["awaiting-label", "voided", "refunded"],
          void: { status: "effect-applied", refund: "refunded" },
        });
      });

      it("puts the carrier's later decision on a shipment that left with another label", async () => {
        const { eventStore, repository, run, reconcile, voidId, seen } = await lostVoid();
        await reconcile(voidId);
        await run(
          {
            ...attach,
            labelReference: "another_label",
            trackingIdentifier: "another_tracking",
            postageProviderLabelId: "another_label",
            postageProviderShipmentId: "another_shipment",
          },
          { type: "DispatchShipment", dispatchedAt: "2026-09-10T00:07:30.000Z" },
        );
        await pool.query(
          `UPDATE fulfillment_shipment_pages
           SET status = 'dispatched', label_status = 'purchased', tracking_identifier = 'another_tracking',
               postage_provider_shipment_id = 'another_shipment', postage_provider_label_id = 'another_label'
           WHERE shipment_id = $1`,
          [shipmentId],
        );
        const { version } = await repository.load(`fulfillment.shipment-${shipmentId}`);
        expect(await refundWebhooks(eventStore, "refunded")()).toBe("refund-resolved-after-rebuy");
        expect((await repository.load(`fulfillment.shipment-${shipmentId}`)).version).toBe(version + 1);
        expect(await seen()).toMatchObject({ void: { status: "effect-applied", refund: "refunded" } });
      });

      it("closes when its postage account has been gone for two days, and the seller is sent to support", async () => {
        const { eventStore, provider, voidId, seen } = await lostVoid();
        const live = createFulfillmentShipmentRuntime({
          eventStore,
          checkpointStore: {} as never,
          db: pool,
          postageLabelProvider: { ...provider, providerMode: "production" } as unknown as PostageLabelProvider,
        });
        const reconcileAfter = async (hours: number) => {
          await pool.query(
            `UPDATE fulfillment_postage_label_operations SET updated_at = now() - make_interval(hours => $2)
             WHERE operation_id = $1`,
            [voidId, hours],
          );
          return live.reconcilePostageOperationLocator({
            operationId: voidId,
            tenantId: "tnt_1",
            subjectKind: "shipment",
            subjectId: shipmentId,
          });
        };
        const purchased = ["label-attached", "purchased", null];
        expect(await reconcileAfter(47)).toEqual({ outcome: "ambiguous" });
        expect(await seen()).toMatchObject({ shipment: purchased, void: { status: "ambiguous" } });

        expect(await reconcileAfter(49)).toEqual({ outcome: "closed" });
        expect(await seen()).toEqual({
          shipment: purchased,
          void: { status: "failed-safe", closed_reason: "postage-account-changed", refund: null },
        });
        expect(await stale()).toEqual([]);

        // Another void would ask an account that knows nothing of the label.
        await expect(
          live.voidLabel(
            { shipmentId, sellerAccountId: "acc_seller", mutationAttemptId: "00000000-0000-4000-8000-000000000003" },
            context,
          ),
        ).rejects.toThrow("Contact support to void it.");
        expect(provider.refundUspsShipment).not.toHaveBeenCalled();
        expect(provider.voidLabel).not.toHaveBeenCalled();
        expect(await stale()).toEqual([]);

        // The old account's own message still counts.
        expect(await refundWebhooks(eventStore, "refunded")()).toBe("refund-refunded");
        expect(await seen()).toEqual({
          shipment: ["awaiting-label", "voided", "refunded"],
          void: { status: "effect-applied", closed_reason: null, refund: "refunded" },
        });
      });

      it("records that the carrier refused, keeps the label, and asks once", async () => {
        const { provider, runtime, seen } = await labelledShipment();
        const request = {
          shipmentId,
          sellerAccountId: "acc_seller",
          mutationAttemptId: "00000000-0000-4000-8000-000000000006",
        };
        provider.voidLabel.mockResolvedValueOnce({
          providerName: "fake-postage",
          providerMode: "test",
          refundReference: null as never,
          refundStatus: "rejected",
          voidedAt: "2026-09-10T00:06:00.000Z",
        });
        for (let asked = 0; asked < 2; asked += 1) {
          await expect(runtime.voidLabel(request, context)).resolves.toMatchObject({ shipmentId });
          expect(await seen()).toEqual({
            shipment: ["label-attached", "void-rejected", "rejected"],
            void: { status: "effect-applied", closed_reason: null, refund: "rejected" },
          });
        }
        expect(provider.voidLabel).toHaveBeenCalledOnce();
        expect(await stale()).toEqual([]);
      });

      it.each([
        [
          "an answer that settles nothing",
          new PostageLabelProviderError({
            kind: "provider",
            message: "Try again for 1 Example Street",
            httpStatus: 503,
            providerCode: "TRY.LATER",
          }),
          { error: "postage_provider_error", httpStatus: 503, providerCode: "TRY.LATER" },
        ],
        [
          "no answer",
          new TypeError("fetch failed for 1 Example Street"),
          { error: "TypeError", httpStatus: null, providerCode: null },
        ],
      ])("keeps what is known of %s, without its text, until the void is settled", async (_name, error, failure) => {
        const { provider, reconcile, runtime, seen } = await labelledShipment();
        provider.voidLabel.mockRejectedValueOnce(error);
        const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        await expect(
          runtime.voidLabel(
            { shipmentId, sellerAccountId: "acc_seller", mutationAttemptId: "00000000-0000-4000-8000-000000000007" },
            context,
          ),
        ).rejects.toThrow("reconciliation is required");
        const { rows } = await pool.query<{ operation_id: string; result: unknown }>(
          `SELECT operation_id, provider_result_json AS result FROM fulfillment_postage_label_operations
           WHERE operation_kind = 'void-label' AND status = 'ambiguous'`,
        );
        expect(rows).toMatchObject([{ result: { failure } }]);
        expect(warned.mock.calls).toEqual([
          [
            "The carrier's answer to a postage request is not known.",
            { shipmentId, operationId: rows[0]!.operation_id, operationKind: "void-label", ...failure },
          ],
        ]);
        warned.mockRestore();
        expect(JSON.stringify(rows)).not.toContain("Example Street");

        // The request that failed holds its claim for a minute.
        await pool.query(
          `UPDATE fulfillment_postage_label_operations
           SET claim_expires_at = now() - interval '1 second' WHERE operation_id = $1`,
          [rows[0]!.operation_id],
        );
        expect(await reconcile(rows[0]!.operation_id)).toMatchObject({ outcome: "effect-applied" });
        expect(await seen()).toMatchObject({ void: { status: "effect-applied", refund: "submitted" } });
      });

      describe("once the carrier accepted it", () => {
        const refunded = { status: "refunded", refundReference: "synthetic_refund" } as const;
        const nothing = { checked: 0, settled: 0, waiting: 0, failed: 0, problems: [] };
        const settled = { ...nothing, checked: 1, settled: 1 };
        const waiting = { ...nothing, checked: 1, waiting: 1 };

        async function acceptedVoid() {
          const harness = await labelledShipment();
          await harness.runtime.voidLabel(
            { shipmentId, sellerAccountId: "acc_seller", mutationAttemptId: "00000000-0000-4000-8000-000000000008" },
            context,
          );
          await pool.query(
            "UPDATE fulfillment_shipment_pages SET label_status = 'void-requested' WHERE shipment_id = $1",
            [shipmentId],
          );
          const { rows } = await pool.query<{ operation_id: string }>(
            "SELECT operation_id FROM fulfillment_postage_label_operations WHERE operation_kind = 'void-label'",
          );
          const voidId = rows[0]!.operation_id;
          /** Looks at it as if it had been accepted this many days ago and was last looked at a day ago. */
          const lookAfter = async (days: number, runtime = harness.runtime) => {
            await pool.query(
              `UPDATE fulfillment_postage_label_operations
               SET completed_at = now() - make_interval(days => $2), claim_expires_at = now() - interval '1 second'
               WHERE operation_id = $1`,
              [voidId, days],
            );
            return runtime.settleUndecidedLabelRefunds(context);
          };
          const decisions = async () =>
            (await harness.repository.load(`fulfillment.shipment-${shipmentId}`)).storedEvents.filter(
              (event) => event.eventType === "fulfillment.shipment.label-refund-status-recorded",
            ).length;
          return { ...harness, voidId, lookAfter, decisions };
        }

        it("is looked at after three days, once a day, and settled as the carrier's own message would", async () => {
          const { eventStore, provider, runtime, seen, lookAfter, decisions } = await acceptedVoid();
          expect(await lookAfter(2)).toEqual(nothing);
          expect(provider.readUspsShipmentRefund).not.toHaveBeenCalled();

          expect(await lookAfter(4)).toEqual(waiting);
          expect(await runtime.settleUndecidedLabelRefunds(context)).toEqual(nothing);
          expect(provider.readUspsShipmentRefund.mock.calls).toEqual([
            [{ providerShipmentId: label.providerShipmentId }],
          ]);

          provider.readUspsShipmentRefund.mockResolvedValueOnce(refunded);
          expect(await lookAfter(5)).toEqual(settled);
          const after = {
            shipment: ["awaiting-label", "voided", "refunded"],
            void: { status: "effect-applied", closed_reason: null, refund: "refunded" },
          };
          expect(await seen()).toEqual(after);

          // The message that was late changes nothing, and nobody asks any more.
          expect(await refundWebhooks(eventStore, "refunded")()).toBe("terminal-refund-status-ignored");
          expect(await lookAfter(40)).toEqual(nothing);
          expect(await seen()).toEqual(after);
          expect(await decisions()).toBe(1);
          expect(provider.refundUspsShipment).not.toHaveBeenCalled();
        });

        it("counts one decision when the carrier's message comes during the look", async () => {
          const { eventStore, provider, seen, lookAfter, decisions } = await acceptedVoid();
          provider.readUspsShipmentRefund.mockImplementationOnce(async () => {
            expect(await refundWebhooks(eventStore, "refunded")()).toBe("refund-refunded");
            return refunded;
          });
          expect(await lookAfter(4)).toEqual(settled);
          expect(await seen()).toMatchObject({ shipment: ["awaiting-label", "voided", "refunded"] });
          expect(await decisions()).toBe(1);
        });

        it("gives the label back when the carrier refused", async () => {
          const { provider, seen, lookAfter } = await acceptedVoid();
          provider.readUspsShipmentRefund.mockResolvedValueOnce({ status: "rejected", refundReference: null });
          expect(await lookAfter(4)).toEqual(settled);
          expect(await seen()).toMatchObject({
            shipment: ["label-attached", "void-rejected", "rejected"],
            void: { status: "failed-safe", closed_reason: "provider-refund-rejected", refund: "rejected" },
          });
        });

        it("is named once it has waited for 30 days", async () => {
          const { eventStore, provider, voidId, lookAfter } = await acceptedVoid();
          const named = { operationId: voidId, shipmentId, since: expect.any(String) };
          expect(await lookAfter(29)).toEqual(waiting);
          expect(await lookAfter(31)).toEqual({ ...waiting, problems: [{ ...named, problem: "undecided" }] });
          provider.readUspsShipmentRefund.mockResolvedValueOnce(null);
          expect(await lookAfter(31)).toEqual({
            ...waiting,
            problems: [{ ...named, problem: "no-refund-at-carrier" }],
          });

          provider.readUspsShipmentRefund.mockClear();
          const live = createFulfillmentShipmentRuntime({
            eventStore,
            checkpointStore: {} as never,
            db: pool,
            postageLabelProvider: { ...provider, providerMode: "production" } as unknown as PostageLabelProvider,
          });
          expect(await lookAfter(4, live)).toEqual(waiting);
          expect(await lookAfter(31, live)).toEqual({
            ...waiting,
            problems: [{ ...named, problem: "other-postage-account" }],
          });
          expect(provider.readUspsShipmentRefund).not.toHaveBeenCalled();
        });

        it("stays open when the carrier cannot be asked, without the error's text", async () => {
          const { provider, runtime, voidId, seen, lookAfter } = await acceptedVoid();
          provider.readUspsShipmentRefund.mockRejectedValueOnce(new TypeError("fetch failed for 1 Example Street"));
          expect(await lookAfter(4)).toEqual({
            ...nothing,
            checked: 1,
            failed: 1,
            problems: [
              { operationId: voidId, shipmentId, since: expect.any(String), problem: "failed", detail: "TypeError" },
            ],
          });
          expect(await runtime.settleUndecidedLabelRefunds(context)).toEqual(nothing);
          expect(await seen()).toMatchObject({ void: { status: "effect-applied", refund: "submitted" } });
        });

        it.each(["the voided label", "another label"])(
          "settles a void that names no tenant while the shipment shows %s, and is then left alone",
          async (shows) => {
            const { provider, run, voidId, lookAfter, decisions, repository } = await acceptedVoid();
            await pool.query(
              `UPDATE fulfillment_postage_label_operations
               SET tenant_id = NULL, seller_account_id = NULL, provider_result_json = NULL WHERE operation_id = $1`,
              [voidId],
            );
            if (shows === "another label") {
              await run({
                ...attach,
                labelReference: "another_label",
                trackingIdentifier: "another_tracking",
                postageProviderLabelId: "another_label",
                postageProviderShipmentId: "another_shipment",
              });
              await pool.query(
                `UPDATE fulfillment_shipment_pages
                 SET status = 'label-attached', label_status = 'purchased', tracking_identifier = 'another_tracking',
                     postage_provider_shipment_id = 'another_shipment', postage_provider_label_id = 'another_label'
                 WHERE shipment_id = $1`,
                [shipmentId],
              );
            }
            provider.readUspsShipmentRefund.mockResolvedValue(refunded);
            expect(await lookAfter(200)).toEqual(settled);
            expect(await decisions()).toBe(1);
            expect((await repository.load(`fulfillment.shipment-${shipmentId}`)).state).toMatchObject(
              shows === "another label"
                ? { labelStatus: "purchased", postageProviderLabelId: "another_label" }
                : { labelRefundStatus: "refunded" },
            );
            expect(await lookAfter(201)).toEqual(nothing);
            expect(provider.readUspsShipmentRefund).toHaveBeenCalledOnce();
          },
        );
      });
      it("gives a repeated void its first answer after the postage account changed, and starts no new one", async () => {
        const { eventStore, provider, runtime } = await labelledShipment();
        const request = {
          shipmentId,
          sellerAccountId: "acc_seller",
          mutationAttemptId: "00000000-0000-4000-8000-000000000004",
        };
        const first = await runtime.voidLabel(request, context);
        const live = createFulfillmentShipmentRuntime({
          eventStore,
          checkpointStore: {} as never,
          db: pool,
          postageLabelProvider: { ...provider, providerMode: "production" } as unknown as PostageLabelProvider,
        });

        expect(await live.voidLabel(request, context)).toEqual(first);
        await expect(
          live.voidLabel({ ...request, mutationAttemptId: "00000000-0000-4000-8000-000000000005" }, context),
        ).rejects.toThrow("Contact support to void it.");
        expect(provider.voidLabel).toHaveBeenCalledOnce();
      });
    });

    describe("a label the carrier sold without the insurance asked for", () => {
      const sold = { providerShipmentId: "uninsured_shipment", providerLabelId: "uninsured_label" };
      const uninsured = () =>
        new PostageLabelProviderError({
          kind: "capability",
          capability: "insurance",
          message: "The carrier did not confirm the requested insurance amount.",
          boughtLabel: { ...sold, trackingIdentifier: "uninsured_tracking" },
        });
      const told = "without the insurance this shipment needs";
      const givenBack = [
        { kind: "purchase-usps-label", status: "failed-safe", closed_reason: "label-uninsured", refund: null },
        { kind: "orphan-label-void", status: "effect-applied", closed_reason: null, refund: "submitted" },
      ];
      /** The shipment's purchase, then the void of its label. */
      async function operations() {
        const { rows } = await pool.query<{ operation_id: string; kind: string; status: string }>(
          `SELECT operation_id, operation_kind AS kind, status, closed_reason,
                  provider_result_json->>'refundStatus' AS refund
           FROM fulfillment_postage_label_operations WHERE subject_id = $1
           ORDER BY operation_kind DESC, created_at`,
          [shipmentId],
        );
        return rows;
      }
      async function expectShipmentWithoutLabel(repository: Awaited<ReturnType<typeof packedShipment>>["repository"]) {
        const { state } = await repository.load(`fulfillment.shipment-${shipmentId}`);
        expect(state).toMatchObject({
          status: "awaiting-label",
          labelStatus: "purchase-error",
          labelErrorCode: "postage_label_uninsured",
          trackingIdentifier: null,
          postageProviderLabelId: null,
        });
        expect(state.labelErrorMessage).toContain(told);
      }

      it("is refunded once when the seller's purchase is answered, and the seller can buy another", async () => {
        const { repository, provider, purchase } = await sellerPurchase();
        const first = "00000000-0000-4000-8000-000000000001";
        provider.purchaseUspsLabel.mockRejectedValueOnce(uninsured());
        const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);

        await expect(purchase(first, "GroundAdvantage")).rejects.toThrow(told);

        const purchaseId = (await operations())[0]!.operation_id;
        expect(warned.mock.calls).toEqual([
          [
            "A label was sold without the insurance asked for.",
            { shipmentId, operationId: purchaseId, providerShipmentId: sold.providerShipmentId },
          ],
        ]);
        warned.mockRestore();
        expect(await operations()).toMatchObject(givenBack);
        expect(provider.refundUspsShipment).toHaveBeenCalledExactlyOnceWith({
          providerShipmentId: sold.providerShipmentId,
        });
        expect(provider.voidLabel).not.toHaveBeenCalled();
        await expectShipmentWithoutLabel(repository);
        expect(await stale()).toEqual([]);
        // The seller sees the label that was not used, and how its refund stands.
        const shipment = await getSellerShipment(pool, shipmentId, "acc_seller");
        expect(
          shipment!.postage_label_operations.map(({ operation_kind, refund_status }) => [
            operation_kind,
            refund_status,
          ]),
        ).toEqual([
          ["orphan-label-void", "submitted"],
          ["purchase-usps-label", null],
        ]);

        await expect(purchase(first, "GroundAdvantage")).rejects.toThrow(told);
        expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();
        expect(await purchase("00000000-0000-4000-8000-000000000002", "GroundAdvantage")).toMatchObject({
          trackingIdentifier: label.trackingIdentifier,
        });
        expect(provider.refundUspsShipment).toHaveBeenCalledOnce();
      });

      it("is refunded once when the reconciliation makes the purchase its caller left behind", async () => {
        const { repository, provider, reconcile } = await packedShipment();
        const { operation } = await reserve("uninsured");
        provider.purchaseUspsLabel.mockRejectedValueOnce(uninsured());

        expect(await reconcile(operation.operation_id)).toEqual({
          outcome: "closed",
          status: "failed-safe",
          closed_reason: "label-uninsured",
          provider_invoked: true,
        });

        expect(await operations()).toMatchObject(givenBack);
        expect(provider.refundUspsShipment).toHaveBeenCalledOnce();
        await expectShipmentWithoutLabel(repository);
      });

      it("is refunded once when it is found later, and is never put on the shipment", async () => {
        const { repository, provider, reconcile, operation } = await unanswered(6);
        provider.recoverPurchasedUspsLabel.mockRejectedValue(uninsured());

        expect(await reconcile(operation.operation_id)).toEqual({
          outcome: "closed",
          status: "failed-safe",
          closed_reason: "label-uninsured",
          provider_invoked: true,
        });

        expect(await operations()).toMatchObject(givenBack);
        expect(provider.refundUspsShipment).toHaveBeenCalledExactlyOnceWith({
          providerShipmentId: sold.providerShipmentId,
        });
        expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
        await expectShipmentWithoutLabel(repository);
        expect(await stale()).toEqual([]);
      });

      it("has one void when two workers find it together", async () => {
        const { provider, reconcile, operation } = await unanswered(6);
        provider.recoverPurchasedUspsLabel.mockRejectedValue(uninsured());

        await Promise.all([reconcile(operation.operation_id), reconcile(operation.operation_id)]);

        expect(await operations()).toMatchObject(givenBack);
        expect(provider.refundUspsShipment).toHaveBeenCalledOnce();
      });

      it("finishes after a stop between closing the purchase and asking the carrier", async () => {
        const { provider, reconcile, operation } = await unanswered(6);
        provider.recoverPurchasedUspsLabel.mockRejectedValue(uninsured());
        provider.refundUspsShipment.mockRejectedValueOnce(new Error("connection lost"));

        expect(await reconcile(operation.operation_id)).toMatchObject({
          outcome: "closed",
          closed_reason: "label-uninsured",
        });
        const [, open] = await operations();
        expect(open).toMatchObject({ kind: "orphan-label-void", status: "reserved" });
        expect(await stale()).toEqual([open!.operation_id]);

        // The provider reads how the refund stands before it asks, so the repeat asks nothing twice.
        expect(await reconcile(open!.operation_id)).toMatchObject({ outcome: "effect-applied" });
        expect(await operations()).toMatchObject(givenBack);
        expect(provider.recoverPurchasedUspsLabel).toHaveBeenCalledOnce();
        expect(await stale()).toEqual([]);
      });

      it("is refunded for a shipment that was cancelled before it was found", async () => {
        const { repository, provider, reconcile, run, operation } = await unanswered(6);
        await run(
          {
            type: "CancelShipment",
            cancelledAt: "2026-09-10T00:01:00.000Z",
            cancellationSignal: {
              orderId: `ord_${shipmentId}` as never,
              origin: "order-cancelled",
              reason: "buyer-cancelled",
            },
          },
          { type: "CancelShipment", cancelledAt: "2026-09-10T00:02:00.000Z" },
        );
        const { version } = await repository.load(`fulfillment.shipment-${shipmentId}`);
        provider.recoverPurchasedUspsLabel.mockRejectedValue(uninsured());

        expect(await reconcile(operation.operation_id)).toMatchObject({ outcome: "closed" });

        expect(await operations()).toMatchObject(givenBack);
        expect((await repository.load(`fulfillment.shipment-${shipmentId}`)).version).toBe(version);
      });
    });
  });

  it("shipment-label-refund-terminal-idempotency rejects a stale operation write after an interleaving", async () => {
    const harness = await refundProducerHarness({ processPostageProviderWebhook: async () => null });
    await pool.query(
      `UPDATE fulfillment_postage_label_operations
       SET status = 'ambiguous', lifecycle_generation = lifecycle_generation + 1,
           closed_reason = 'synthetic-interleaving', updated_at = '2026-09-10T00:03:30.000Z'
       WHERE operation_id = $1`,
      [harness.operation.operation_id],
    );

    await expect(
      recordPostageVoidOperationTerminal(pool, {
        operationId: harness.operation.operation_id,
        tenantId: harness.operation.tenant_id,
        subjectKind: harness.operation.subject_kind,
        subjectId: harness.operation.subject_id,
        expectedStatus: harness.operation.status,
        expectedLifecycleGeneration: harness.operation.lifecycle_generation,
        expectedUpdatedAt: harness.operation.updated_at,
        refundStatus: "refunded",
        refundReference: "synthetic_refund_A",
        resolvedAt: "2026-09-10T00:04:00.000Z",
      }),
    ).resolves.toBeNull();
    const preserved = await pool.query<{ status: string; lifecycle_generation: number; closed_reason: string }>(
      `SELECT status, lifecycle_generation, closed_reason FROM fulfillment_postage_label_operations
       WHERE operation_id = $1`,
      [harness.operation.operation_id],
    );
    expect(preserved.rows).toEqual([
      {
        status: "ambiguous",
        lifecycle_generation: harness.operation.lifecycle_generation + 1,
        closed_reason: "synthetic-interleaving",
      },
    ]);
  });

  it("issue-7171-non-provider-atomic-replay leaves no fact or receipt before appendToStreams and replays read-only after it", async () => {
    const shipmentId = "shp_atomic_cut";
    const attemptId = "018f47d2-9d2a-4d68-8f33-6fb718c3f001";
    const harness = await atomicHarness(shipmentId);
    const attemptStreamId = fulfillmentMutationAttemptStreamId({
      tenantId: "tnt_1",
      sellerAccountId: "acc_seller",
      subjectKind: "shipment",
      subjectId: shipmentId,
      key: attemptId,
    });
    const beforeCut: EventStore = {
      ...harness.eventStore,
      appendToStreams: async () => {
        throw new Error("fault-before-appendToStreams");
      },
    };
    await expect(executeAtomic(harness, { shipmentId, attemptId, eventStore: beforeCut })).rejects.toThrow(
      "fault-before-appendToStreams",
    );
    expect(await harness.eventStore.readStream({ streamId: `fulfillment.shipment-${shipmentId}` })).toHaveLength(1);
    expect(await harness.eventStore.readStream({ streamId: attemptStreamId })).toHaveLength(0);

    const afterCut: EventStore = {
      ...harness.eventStore,
      appendToStreams: async (inputs) => {
        await harness.eventStore.appendToStreams!(inputs);
        throw new Error("fault-after-appendToStreams");
      },
    };
    await expect(executeAtomic(harness, { shipmentId, attemptId, eventStore: afterCut })).rejects.toThrow(
      "fault-after-appendToStreams",
    );
    expect(await harness.eventStore.readStream({ streamId: `fulfillment.shipment-${shipmentId}` })).toHaveLength(2);
    expect(await harness.eventStore.readStream({ streamId: attemptStreamId })).toHaveLength(1);
    await expect(executeAtomic(harness, { shipmentId, attemptId })).resolves.toMatchObject({
      replayed: true,
      subjectVersion: 2,
    });
    expect(await harness.eventStore.readStream({ streamId: `fulfillment.shipment-${shipmentId}` })).toHaveLength(2);
    expect(await harness.eventStore.readStream({ streamId: attemptStreamId })).toHaveLength(1);
  });

  it("issue-7171-non-provider-atomic-replay enforces zero-event Shipment versions and no_stream attempt guards", async () => {
    const shipmentId = "shp_atomic_guards";
    const harness = await atomicHarness(shipmentId);
    await executeAtomic(harness, {
      shipmentId,
      attemptId: "118f47d2-9d2a-4d68-8f33-6fb718c3f002",
    });
    let injectedShipmentRace = false;
    let zeroEventConflict = false;
    const zeroEventGuard: EventStore = {
      ...harness.eventStore,
      appendToStreams: async (inputs) => {
        if (!injectedShipmentRace) {
          injectedShipmentRace = true;
          await harness.eventStore.appendToStream({
            streamId: `fulfillment.shipment-${shipmentId}`,
            expectedVersion: 2,
            context,
            events: [
              {
                eventType: "fulfillment.shipment.packing-started",
                payload: { shipmentId, startedAt: "2026-08-23T00:01:01.000Z" },
              },
            ],
          });
        }
        try {
          return await harness.eventStore.appendToStreams!(inputs);
        } catch (error) {
          if ((error as { code?: string }).code === "concurrency_conflict") zeroEventConflict = true;
          throw error;
        }
      },
    };
    await expect(
      executeAtomic(harness, {
        shipmentId,
        attemptId: "218f47d2-9d2a-4d68-8f33-6fb718c3f003",
        eventStore: zeroEventGuard,
      }),
    ).resolves.toMatchObject({ resultClass: "unchanged", subjectVersion: 3 });
    expect(zeroEventConflict).toBe(true);

    const poisonedAttemptId = "318f47d2-9d2a-4d68-8f33-6fb718c3f004";
    const poisonedAttemptStream = fulfillmentMutationAttemptStreamId({
      tenantId: "tnt_1",
      sellerAccountId: "acc_seller",
      subjectKind: "shipment",
      subjectId: shipmentId,
      key: poisonedAttemptId,
    });
    let injectedAttemptRace = false;
    let noStreamConflict = false;
    const noStreamGuard: EventStore = {
      ...harness.eventStore,
      appendToStreams: async (inputs) => {
        if (!injectedAttemptRace) {
          injectedAttemptRace = true;
          await harness.eventStore.appendToStream({
            streamId: poisonedAttemptStream,
            expectedVersion: "no_stream",
            context,
            events: [{ eventType: "fulfillment.shipment.mutation-attempt-poison.v1", payload: { schemaVersion: 999 } }],
          });
        }
        try {
          return await harness.eventStore.appendToStreams!(inputs);
        } catch (error) {
          if ((error as { code?: string }).code === "concurrency_conflict") noStreamConflict = true;
          throw error;
        }
      },
    };
    await expect(
      executeAtomic(harness, { shipmentId, attemptId: poisonedAttemptId, eventStore: noStreamGuard }),
    ).rejects.toBeInstanceOf(ShipmentHistoryPoisonedError);
    expect(noStreamConflict).toBe(true);
    expect(await harness.eventStore.readStream({ streamId: `fulfillment.shipment-${shipmentId}` })).toHaveLength(3);
    expect(await harness.eventStore.readStream({ streamId: poisonedAttemptStream })).toHaveLength(1);
  });

  it("issue-7171-read-only-recovery-route never resolves a same-seller key from another Shipment", async () => {
    await pool.query(
      `INSERT INTO fulfillment_shipment_pages (
         shipment_id, tenant_id, order_id, buyer_account_id, seller_account_id, shipping_option,
         status, package_status, created_at, updated_at
       ) VALUES ('shp_7171_other','tnt_1','ord_other','acc_buyer','acc_seller','standard','awaiting-label','packed',now(),now())`,
    );
    await pool.query(
      `INSERT INTO fulfillment_shipment_tenant_resolutions
       (shipment_id, tenant_id, seller_account_id, status, reason_code, resolved_at)
       VALUES ('shp_7171_other','tnt_1','acc_seller','resolved','authoritative-history',now())`,
    );
    await reserve("digest-addressed-shipment", "purchase:shp_7171:addressed");
    await expect(
      findPostageOperationByDigest(pool, {
        tenantId: "tnt_1",
        sellerAccountId: "acc_seller",
        subjectKind: "shipment",
        subjectId: "shp_7171_other",
        keyDigest: "digest-addressed-shipment",
      }),
    ).resolves.toBeNull();
  });

  it("keeps the completed ReturnShipment webhook receipt byte-unchanged on different-hash redelivery", async () => {
    await pool.query(
      `INSERT INTO fulfillment_return_shipment_provider_events (
         provider_event_id, provider_name, provider_mode, event_kind, provider_object_reference,
         return_shipment_id, tracking_identifier, status, status_detail, semantic_milestone,
         occurred_at, received_at, processing_result, payload_json, payload_hash, handoff_state
       ) VALUES (
         'pev_7171_immutable','fake','test','tracking-status','trk_obj_7171',
         'rsh_7171','trk_7171','delivered',NULL,'delivered',
         '2026-08-23T00:00:00.000Z','2026-08-23T00:00:01.000Z','recorded','{}','immutable-original-hash','completed'
       )`,
    );
    const before = await pool.query<{ receipt: unknown }>(
      `SELECT to_jsonb(receipt) AS receipt FROM fulfillment_return_shipment_provider_events AS receipt
       WHERE provider_event_id = 'pev_7171_immutable'`,
    );
    const result = await processReturnShipmentTrackingEvent(
      {
        db: pool,
        commandHandler: async () => {
          throw new Error("hash mismatch must not reach command handling");
        },
        streamIdFor: (id) => `fulfillment.return-shipment-${id}`,
      },
      {
        providerEventId: "pev_7171_immutable",
        providerName: "fake",
        providerMode: "test",
        eventKind: "tracking-status",
        providerObjectReference: "trk_obj_7171",
        providerShipmentId: null,
        trackingIdentifier: "trk_7171",
        status: "delivered",
        statusDetail: "different normalized hash",
        message: null,
        occurredAt: "2026-08-23T00:00:00.000Z",
        payload: { ignoredRawProviderEnrichment: true },
      },
      context,
    );
    const after = await pool.query<{ receipt: unknown }>(
      `SELECT to_jsonb(receipt) AS receipt FROM fulfillment_return_shipment_provider_events AS receipt
       WHERE provider_event_id = 'pev_7171_immutable'`,
    );
    expect(result).toMatchObject({ status: "quarantined", processingResult: "payload-hash-mismatch" });
    expect(after.rows[0]?.receipt).toEqual(before.rows[0]?.receipt);
  });

  it("issue-7171-history-tenant-migration-bounds installs the retained tenant ledger and closed lifecycle schema", async () => {
    const columns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'fulfillment_postage_label_operations'`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining([
        "tenant_id",
        "key_digest",
        "request_hash",
        "target_key",
        "claim_token",
        "lifecycle_generation",
      ]),
    );
    const ledger = await pool.query(
      `SELECT status, tenant_id FROM fulfillment_shipment_tenant_resolutions WHERE shipment_id = 'shp_7171'`,
    );
    expect(ledger.rows).toEqual([{ status: "resolved", tenant_id: "tnt_1" }]);
  });

  it("issue-7171-source-worker-webhook-races discovers every resolved tenant through opaque stable pagination", async () => {
    await pool.query(
      `INSERT INTO fulfillment_shipment_pages (
         shipment_id, tenant_id, order_id, buyer_account_id, seller_account_id, shipping_option,
         status, package_status, created_at, updated_at
       ) VALUES ('shp_7171_b','tnt_2','ord_2','acc_buyer_2','acc_seller_2','standard','awaiting-label','packed',now(),now())`,
    );
    await pool.query(
      `INSERT INTO fulfillment_shipment_tenant_resolutions
       (shipment_id, tenant_id, seller_account_id, status, reason_code, resolved_at)
       VALUES ('shp_7171_b','tnt_2','acc_seller_2','resolved','authoritative-history',now())`,
    );
    await reserve("digest-tenant-a", "purchase:shp_7171:tenant-a");
    await reservePostageOperation(pool, {
      tenantId: "tnt_2",
      sellerAccountId: "acc_seller_2",
      subjectKind: "shipment",
      subjectId: "shp_7171_b",
      keyDigest: "digest-tenant-b",
      requestHash: "request-tenant-b",
      targetKey: "purchase:shp_7171_b:tenant-b",
      operationKind: "purchase-usps-label",
      providerName: "fake-postage",
      providerMode: "test",
      request: { serviceLevel: "USPS_GROUND_ADVANTAGE" },
    });
    const first = await listStalePostageOperationLocators(pool, {
      staleBefore: new Date(Date.now() + 60_000).toISOString(),
      limit: 1,
    });
    const second = await listStalePostageOperationLocators(pool, {
      staleBefore: new Date(Date.now() + 60_000).toISOString(),
      afterUpdatedAt: first[0]!.updatedAt,
      afterOperationId: first[0]!.operationId,
      limit: 1,
    });
    const locators = [...first, ...second];

    expect(new Set(locators.map((locator) => locator.tenantId))).toEqual(new Set(["tnt_1", "tnt_2"]));
    expect(Object.keys(locators[0]!).sort()).toEqual([
      "operationId",
      "subjectId",
      "subjectKind",
      "tenantId",
      "updatedAt",
    ]);
    expect(JSON.stringify(locators)).not.toContain("digest-tenant");
  });
});
