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
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PostageProviderWebhookEvent } from "@chase-sets/postage-labels";
import { module as fulfillmentModule } from "../../../index";
import { processReturnShipmentTrackingEvent } from "../../return-shipments/api/tracking-ingestion";
import { carrierEventRetryMinutes } from "../read-model/carrier-event-retry";
import { createFulfillmentShipmentRuntime } from "./runtime";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = adminDatabaseUrl ? describe : describe.skip;

describeDb("carrier events and the shipment they are about", () => {
  let pool: PgTransactionalPool;
  const context = {
    tenantId: "tnt_1",
    audit: { performedByUserId: "usr_1", forAccountId: "acc_seller" },
  } as EventStoreContext;
  const shipmentId = "shp_carrier";
  const stream = `fulfillment.shipment-${shipmentId}`;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["fulfillment"], "carrier_events");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillmentModule, pool);
    await pool.query(
      `INSERT INTO fulfillment_shipment_tenant_resolutions
       (shipment_id, tenant_id, seller_account_id, status, reason_code, resolved_at)
       VALUES ($1, 'tnt_1', 'acc_seller', 'resolved', 'authoritative-history', now())`,
      [shipmentId],
    );
  });
  afterAll(async () => closeMultiContextTestPools({ fulfillment: pool }));

  function carrier(deps: Partial<Parameters<typeof createFulfillmentShipmentRuntime>[0]> = {}) {
    const next: PostageProviderWebhookEvent[] = [];
    const runtime = createFulfillmentShipmentRuntime({
      eventStore: createPostgresEventStore({ pool }),
      checkpointStore: {} as never,
      db: pool,
      postageWebhookGateway: { processPostageProviderWebhook: async () => next.shift() ?? null },
      ...deps,
    });
    return {
      runtime,
      deliver: (event: PostageProviderWebhookEvent) => {
        next.push(event);
        return runtime.processPostageProviderWebhook(
          { rawBody: "{}", method: "POST", path: "/postage/webhooks", headers: new Headers() },
          context,
        );
      },
      retry: () => runtime.retryUnmatchedCarrierEvents({}, context),
    };
  }
  type Runtime = ReturnType<typeof carrier>["runtime"];

  const address = (name: string) => ({
    name,
    line1: "1 Test St",
    city: "Austin",
    state: "TX",
    postalCode: "78701",
    country: "US",
  });

  async function pack(runtime: Runtime) {
    for (const command of [
      {
        type: "CreateShipment",
        shipmentId,
        orderId: "ord_carrier",
        buyerAccountId: "acc_buyer",
        sellerAccountId: "acc_seller",
        shippingOption: "standard",
        shippingDestinationSnapshot: address("Synthetic Buyer"),
        shippingOriginSnapshot: address("Synthetic Seller"),
        lines: [
          {
            lineId: "spl_carrier",
            orderLineId: "oli_carrier",
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Synthetic card",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: "2026-09-10T00:00:00.000Z",
      },
      { type: "StartShipmentPacking", startedAt: "2026-09-10T00:00:10.000Z" },
      { type: "ConfirmShipmentPackingLine", lineId: "spl_carrier", confirmedAt: "2026-09-10T00:00:20.000Z" },
      { type: "PrepareShipmentPackage", packageCount: 1, preparedAt: "2026-09-10T00:00:30.000Z" },
    ]) {
      await runtime.commandHandler({ streamId: stream, context, command: command as never });
    }
  }

  async function attach(runtime: Runtime, label = "A") {
    await runtime.commandHandler({
      streamId: stream,
      context,
      command: {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: `label_${label}`,
        trackingIdentifier: `tracking_${label}`,
        postageProviderName: "synthetic-postage",
        postageProviderMode: "test",
        postageProviderShipmentId: `provider_shipment_${label}`,
        postageProviderLabelId: `label_${label}`,
        postageAmountCents: 499,
        postageCurrency: "USD",
        attachedAt: "2026-09-10T00:01:00.000Z",
      },
    });
  }

  async function operation(kind: "purchase-usps-label" | "void-label", label = "A") {
    await pool.query(
      `INSERT INTO fulfillment_postage_label_operations (
         operation_key, operation_id, operation_kind, subject_kind, subject_id, tenant_id, seller_account_id,
         key_digest, request_hash, target_key, provider_name, provider_mode, idempotency_key, status,
         provider_invoked, provider_shipment_id, provider_label_id, tracking_identifier, provider_result_json,
         created_at, updated_at
       ) VALUES ($1, $1, $2, 'shipment', $3, 'tnt_1', 'acc_seller', $1, $1, $1, 'synthetic-postage', 'test', $1,
         'effect-applied', true, $4, $5, $6, $7, now(), now())`,
      [
        `${kind}:${label}`,
        kind,
        shipmentId,
        `provider_shipment_${label}`,
        `label_${label}`,
        `tracking_${label}`,
        kind === "void-label" ? JSON.stringify({ refundStatus: "submitted" }) : null,
      ],
    );
  }

  function scan(status: string, overrides: Partial<PostageProviderWebhookEvent> = {}): PostageProviderWebhookEvent {
    return {
      providerEventId: `evt_${status}`,
      providerName: "synthetic-postage",
      providerMode: "test",
      eventKind: "tracking-status",
      providerObjectReference: "tracker_A",
      providerShipmentId: "provider_shipment_A",
      trackingIdentifier: "tracking_A",
      status,
      statusDetail: null,
      message: null,
      // As a carrier writes it, without milliseconds.
      occurredAt: "2026-09-11T01:00:00Z",
      receivedAt: new Date().toISOString(),
      payload: { id: `evt_${status}`, nested: { b: 1, a: "x" } },
      ...overrides,
    } as PostageProviderWebhookEvent;
  }

  async function facts() {
    const rows = await pool.query<{ event_type: string }>(
      `SELECT event_type FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version`,
      [stream],
    );
    return rows.rows.map((row) => row.event_type.replace("fulfillment.shipment.", "")).slice(4);
  }

  async function receipts() {
    return (
      await pool.query(
        `SELECT provider_event_id, handoff_state, processing_result, subject_id
         FROM fulfillment_postage_provider_events ORDER BY provider_event_id`,
      )
    ).rows;
  }

  /** Moves every stored carrier event into the past, and lets its last claim run out. */
  async function age(minutes: number) {
    await pool.query(
      `UPDATE fulfillment_postage_provider_events
       SET received_at = now() - $1 * interval '1 minute', claim_expires_at = now() - interval '1 second'`,
      [minutes],
    );
    await pool.query(
      `UPDATE fulfillment_return_shipment_provider_events SET claim_expires_at = now() - interval '1 second'`,
    );
  }

  it("records a delivery while the shipment has no page", async () => {
    const { runtime, deliver } = carrier();
    await pack(runtime);
    await attach(runtime);
    await operation("purchase-usps-label");

    expect(await deliver(scan("delivered"))).toMatchObject({ shipmentId, processingResult: "delivered" });
    expect(await facts()).toEqual(["label-attached", "dispatched", "delivered"]);
    expect(await deliver(scan("delivered"))).toMatchObject({ status: "duplicate", processingResult: "delivered" });
    expect(await facts()).toHaveLength(3);
  });

  it("records a delivery while the shipment's page still shows an earlier step", async () => {
    const { runtime, deliver } = carrier();
    await pack(runtime);
    await attach(runtime);
    await pool.query(
      `INSERT INTO fulfillment_shipment_pages (
         shipment_id, tenant_id, order_id, buyer_account_id, seller_account_id, shipping_option, status, package_status,
         label_status, tracking_identifier, postage_provider_shipment_id, postage_provider_name, postage_provider_mode,
         created_at, updated_at
       ) VALUES ($1, 'tnt_1', 'ord_carrier', 'acc_buyer', 'acc_seller', 'standard', 'awaiting-label', 'packed',
         'not-purchased', 'tracking_A', 'provider_shipment_A', 'synthetic-postage', 'test', now(), now())`,
      [shipmentId],
    );

    expect(await deliver(scan("delivered"))).toMatchObject({ shipmentId, processingResult: "delivered" });
    expect(await facts()).toEqual(["label-attached", "dispatched", "delivered"]);
  });

  it("records a refund of a voided label while the shipment has no page", async () => {
    const { runtime, deliver } = carrier();
    await pack(runtime);
    await attach(runtime);
    await runtime.commandHandler({
      streamId: stream,
      context,
      command: {
        type: "VoidShipmentLabel",
        postageProviderLabelId: "label_A",
        refundStatus: "submitted",
        refundReference: "refund_A",
        voidedAt: "2026-09-10T00:02:00.000Z",
      },
    });
    await operation("purchase-usps-label");
    await operation("void-label");
    const refund = scan("refunded", { eventKind: "refund-status", occurredAt: "2026-09-11T01:00:00.000Z" });

    expect(await deliver(refund)).toMatchObject({ shipmentId, processingResult: "refund-refunded" });
    expect(await facts()).toEqual(["label-attached", "label-voided", "label-refund-status-recorded"]);
  });

  it("tries a scan again that came before its label was on the shipment", async () => {
    const { runtime, deliver, retry } = carrier();
    await pack(runtime);
    await operation("purchase-usps-label");

    expect(await deliver(scan("in_transit"))).toMatchObject({ shipmentId: null, processingResult: "unmatched" });
    await attach(runtime);
    expect(await retry()).toMatchObject({ checked: 0 });
    await age(6);
    expect(await retry()).toEqual({ checked: 1, settled: 1, waiting: 0, givenUp: 0, failed: 0, problems: [] });
    expect(await facts()).toEqual(["label-attached", "dispatched"]);
    expect(await receipts()).toEqual([
      {
        provider_event_id: "evt_in_transit",
        handoff_state: "completed",
        processing_result: "dispatched",
        subject_id: shipmentId,
      },
    ]);
    await age(5_000);
    expect(await retry()).toMatchObject({ checked: 0 });
    // The carrier's own repeat of the same event is still known.
    expect(await deliver(scan("in_transit"))).toMatchObject({ status: "duplicate", processingResult: "dispatched" });
  });

  it("does not record a scan of a label the shipment no longer uses", async () => {
    const { runtime, deliver } = carrier();
    await pack(runtime);
    await attach(runtime);
    await runtime.commandHandler({
      streamId: stream,
      context,
      command: {
        type: "VoidShipmentLabel",
        postageProviderLabelId: "label_A",
        refundStatus: "submitted",
        refundReference: "refund_A",
        voidedAt: "2026-09-10T00:02:00.000Z",
      },
    });
    await attach(runtime, "B");
    await operation("purchase-usps-label", "A");
    await operation("purchase-usps-label", "B");

    expect(await deliver(scan("delivered"))).toMatchObject({ shipmentId: null, processingResult: "unmatched" });
    expect(await facts()).toEqual(["label-attached", "label-voided", "label-attached"]);
  });

  it.each([
    ["another account", { providerMode: "production" as const }, ""],
    [
      "a shipment whose seller is in doubt",
      {},
      "UPDATE fulfillment_shipment_tenant_resolutions SET status = 'quarantined', tenant_id = NULL",
    ],
    ["another tenant's purchase", {}, "UPDATE fulfillment_postage_label_operations SET tenant_id = 'tnt_2'"],
  ])("leaves an event of %s unmatched", async (_name, overrides, sql) => {
    const { runtime, deliver } = carrier();
    await pack(runtime);
    await attach(runtime);
    await operation("purchase-usps-label");
    if (sql) await pool.query(sql);

    expect(await deliver(scan("delivered", overrides))).toMatchObject({ processingResult: "unmatched" });
    expect(await facts()).toEqual(["label-attached"]);
  });

  it("stops after its last try and keeps the event as unmatched", async () => {
    const { deliver, retry } = carrier();
    await deliver(scan("delivered"));
    for (const [index, minutes] of carrierEventRetryMinutes.entries()) {
      await age(minutes - 1);
      expect(await retry()).toMatchObject({ checked: 0 });
      await age(minutes + 1);
      const last = index === carrierEventRetryMinutes.length - 1;
      expect(await retry()).toEqual({
        checked: 1,
        settled: 0,
        waiting: last ? 0 : 1,
        givenUp: last ? 1 : 0,
        failed: 0,
        problems: last
          ? [
              {
                providerEventId: "evt_delivered",
                eventKind: "tracking-status",
                lastTry: true,
                problem: "no-subject-found",
              },
            ]
          : [],
      });
    }
    await age(5_000);
    expect(await retry()).toMatchObject({ checked: 0 });
    expect(await receipts()).toEqual([
      {
        provider_event_id: "evt_delivered",
        handoff_state: "unmatched",
        processing_result: "unmatched",
        subject_id: null,
      },
    ]);
  });

  it("does not try an event older than twice its schedule, even one that was never tried", async () => {
    const { deliver, retry } = carrier();
    await deliver(scan("delivered"));
    const limit = 2 * carrierEventRetryMinutes[carrierEventRetryMinutes.length - 1]!;
    await age(limit + 1);
    expect(await retry()).toMatchObject({ checked: 0 });
    await age(limit - 1);
    expect(await retry()).toMatchObject({ checked: 1 });
  });

  it("finishes an event whose request stopped halfway, and one failure does not hold up the next", async () => {
    let broken = true;
    const eventStore = createPostgresEventStore({ pool });
    const { runtime, deliver, retry } = carrier({
      eventStore: {
        ...eventStore,
        appendToStream: async (input) => {
          if (broken && input.events.some((event) => event.eventType === "fulfillment.shipment.dispatched"))
            throw new Error("simulated connection loss");
          return eventStore.appendToStream(input);
        },
      },
    });
    await pack(runtime);
    await attach(runtime);
    await operation("purchase-usps-label");

    await expect(deliver(scan("in_transit"))).rejects.toThrow("simulated connection loss");
    await deliver(
      scan("delivered", { providerEventId: "evt_other", trackingIdentifier: "elsewhere", providerShipmentId: null }),
    );
    await age(6);
    expect(await retry()).toEqual({
      checked: 2,
      settled: 0,
      waiting: 1,
      givenUp: 0,
      failed: 1,
      problems: [
        {
          providerEventId: "evt_in_transit",
          eventKind: "tracking-status",
          lastTry: false,
          problem: "failed",
          detail: "Error",
        },
      ],
    });
    broken = false;
    await age(16);
    expect(await retry()).toMatchObject({ checked: 2, settled: 1, waiting: 1, failed: 0 });
    expect(await facts()).toEqual(["label-attached", "dispatched"]);
  });

  it("offers a scan that found no return to the returns again, as the same event", async () => {
    const seen: PostageProviderWebhookEvent[] = [];
    let found = false;
    const { deliver, retry } = carrier({
      returnTrackingFallback: async (event, eventContext) => {
        seen.push(event);
        if (found) return { returnShipmentId: "rsh_1", processingResult: "in-transit" };
        const result = await processReturnShipmentTrackingEvent(
          { db: pool, commandHandler: undefined as never, streamIdFor: String },
          event,
          eventContext,
        );
        return { returnShipmentId: result.returnShipmentId, processingResult: result.processingResult };
      },
    });
    const event = scan("in_transit");
    expect(await deliver(event)).toMatchObject({ processingResult: "unmatched" });
    await age(6);
    expect(await retry()).toMatchObject({ checked: 1, waiting: 1 });
    expect(seen[1]).toEqual(event);
    found = true;
    await age(16);
    expect(await retry()).toMatchObject({ checked: 1, settled: 1 });
    expect(await receipts()).toEqual([
      {
        provider_event_id: "evt_in_transit",
        handoff_state: "completed",
        processing_result: "return:in-transit",
        subject_id: "rsh_1",
      },
    ]);
  });
});
