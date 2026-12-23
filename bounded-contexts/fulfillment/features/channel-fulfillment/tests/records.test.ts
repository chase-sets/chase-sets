import { describe, expect, it } from "vitest";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { defaultPostagePolicy } from "@chase-sets/product-measures";
import { buildChannelObservationHandlers } from "../integrations/observations";
import { channelFulfillmentRecordId, statusDecision } from "../domain/record";
import { accepted, largeObservation, ports, unlinkedLine } from "./fixtures";
import { EVENT_STORE_MAX_PAYLOAD_BYTES } from "@chase-sets/event-core-postgres";
import type {
  ChannelFulfillmentRecordSnapshot,
  ChannelOrderFulfillmentAcceptedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import { readChannelRecordSnapshot } from "../integrations/snapshot";

const eventType = "channels.order-fulfillment-observation.accepted";
const statusType = "channels.order-fulfillment-observation.status-changed";
const audit = { performedByUserId: "usr_worker", forAccountId: accepted.accountId };

function setup() {
  const { eventStore: store, streams } = createInMemoryEventStore();
  const resolvers = ports();
  const handlers = buildChannelObservationHandlers(store, store.appendToStream, resolvers);
  const accept = (data: ChannelOrderFulfillmentAcceptedPayload = accepted, tenantId = "tnt_1") =>
    handlers[eventType]!(buildTransportEvent(eventType, data, { tenantId, audit }));
  const status = (value: "cancelled" | "refunded" | "active") =>
    handlers[statusType]!(
      buildTransportEvent(
        statusType,
        {
          accountId: accepted.accountId,
          providerKey: accepted.providerKey,
          connectionId: accepted.connectionId,
          externalOrderReference: accepted.externalOrderReference,
          status: value,
        },
        { tenantId: "tnt_1", audit },
      ),
    );
  return { store, streams, resolvers, accept, status };
}

describe("accepted channel orders", () => {
  it.each(["duplicate part", "foreign-tenant part", "duplicate marker", "wrong account"] as const)(
    "quarantines a multipart record with a %s on replay",
    async (fault) => {
      const { accept, store, streams, resolvers } = setup();
      const data = largeObservation(112);
      await accept(data);
      const events = await store.readAll();
      const created = events.at(-1)!;
      const other = buildTransportEvent("test", {});
      const extra = fault === "duplicate marker" ? created : events[0]!;
      const malformed =
        fault === "wrong account"
          ? events.map((event) => ({ ...event, forAccountId: other.audit.forAccountId }))
          : [
              ...events,
              {
                ...extra,
                streamVersion: events.length + 1,
                tenantId: fault === "foreign-tenant part" ? other.tenantId : created.tenantId,
              },
            ];
      streams.set(created.streamId, malformed);
      await accept(data);
      await accept(data);
      expect((await store.readAll()).slice(events.length).map((event) => event.eventType)).toEqual([
        "fulfillment.channel-fulfillment-record.quarantined",
      ]);
      expect(readChannelRecordSnapshot(malformed)).toBeUndefined();
      expect(resolvers.postagePolicyResolver).toHaveBeenCalledOnce();
    },
  );

  it.each([112, 500])("bounds a %i-line enriched record by UTF-8 bytes and replays it once", async (count) => {
    const { accept, store, resolvers } = setup();
    const observation = largeObservation(count);
    const size = Buffer.byteLength(JSON.stringify(observation));
    if (count === 112) expect(size).toBeLessThanOrEqual(EVENT_STORE_MAX_PAYLOAD_BYTES);
    await accept(observation);
    await accept(observation);
    const events = await store.readAll();
    expect(Math.max(...events.map((e) => Buffer.byteLength(JSON.stringify(e.payload))))).toBeLessThanOrEqual(
      EVENT_STORE_MAX_PAYLOAD_BYTES,
    );
    expect(events.filter((e) => e.eventType === "fulfillment.channel-fulfillment-record.created")).toHaveLength(1);
    expect(events.at(-1)?.eventType).toBe("fulfillment.channel-fulfillment-record.created");
    expect(readChannelRecordSnapshot(events)).toMatchObject({
      shipTo: observation.shipTo,
      lines: observation.lines,
      origins: [{ storageLocationId: "loc_1" }],
      packagePlan: { missingProductIds: observation.lines.map((line) => line.productId) },
    });
    expect(readChannelRecordSnapshot(events.slice(1))).toBeUndefined();
    expect(
      readChannelRecordSnapshot([
        { ...events[0]!, tenantId: buildTransportEvent("test", {}).tenantId },
        ...events.slice(1),
      ]),
    ).toBeUndefined();
    expect(resolvers.postagePolicyResolver).toHaveBeenCalledOnce();
  });

  it("plans an order that must be tracked as a parcel and records that its channel keeps the address", async () => {
    const { accept, resolvers, store } = setup();
    resolvers.productMeasureResolver.mockResolvedValue([
      {
        product_id: "prod_1",
        measure_snapshot: {
          productId: "prod_1",
          catalogItemId: "cat_1",
          selectedOptions: [],
          measureVersion: "1",
          unitLengthInches: 3.5,
          unitWidthInches: 2.5,
          unitHeightInches: 0.01,
          unitWeightOunces: 0.1,
          physicalFlags: ["bendable"],
          stackBehavior: "stackable-height",
          source: "profile",
          confidence: "measured",
        },
      },
    ]);
    const small = {
      ...accepted,
      productAmount: "3.00",
      lines: accepted.lines.map((line) => ({ ...line, unitPriceAmount: "1.50" })),
    };
    await accept({ ...small, externalOrderReference: "letter" });
    await accept({ ...small, externalOrderReference: "tracked", shipTo: null, label: "tracked" });
    const [letter, tracked] = (await store.readAll()).map(
      (event) => readChannelRecordSnapshot([event]) as ChannelFulfillmentRecordSnapshot,
    );
    expect(letter).not.toHaveProperty("label");
    expect(letter!.packagePlan.packages[0]?.mailpieceClass).toBe("letter");
    expect(tracked).toMatchObject({ shipTo: null, label: "tracked", exceptions: [] });
    expect(tracked!.packagePlan.packages[0]?.mailpieceClass).toBe("parcel");
  });

  it("plans a card that is not linked to a Product as one card, and never guesses the size of anything else", async () => {
    const { accept, resolvers, store } = setup();
    const unlinked = (externalOrderReference: string, singleCard: boolean) =>
      accept({
        ...accepted,
        externalOrderReference,
        productAmount: "10.00",
        lines: [unlinkedLine({ condition: "Near Mint", singleCard })],
      });
    await unlinked("card", true);
    await unlinked("sealed", false);
    const [card, sealed] = (await store.readAll()).map(
      (event) => readChannelRecordSnapshot([event]) as ChannelFulfillmentRecordSnapshot,
    );
    expect(resolvers.productMeasureResolver.mock.calls).toEqual([[[]], [[]]]);
    expect(card).toMatchObject({
      exceptions: [],
      lines: [{ inventoryItemId: null, catalogItemId: null, productId: null }],
      packagePlan: { packageCount: 1, packages: [{ mailpieceClass: "letter" }], missingProductIds: [] },
    });
    expect(sealed).toMatchObject({
      exceptions: ["missing-product-measures"],
      packagePlan: { packages: [], missingProductIds: ["unlinked"] },
    });
  });

  it("keeps the measured line's physical signature requirement when another product lacks measures", async () => {
    const { accept, resolvers, store } = setup();
    resolvers.postagePolicyResolver.mockResolvedValue({
      ...defaultPostagePolicy,
      signatureRequiredPhysicalFlags: ["metal"],
    });
    resolvers.productMeasureResolver.mockResolvedValue([
      {
        product_id: "prod_1",
        measure_snapshot: {
          productId: "prod_1",
          catalogItemId: "cat_1",
          selectedOptions: [],
          measureVersion: "1",
          unitLengthInches: 3,
          unitWidthInches: 2,
          unitHeightInches: 0.1,
          unitWeightOunces: 1,
          physicalFlags: ["metal"],
          stackBehavior: "stackable-height",
          source: "profile",
          confidence: "measured",
        },
      },
    ]);
    const line = accepted.lines[0]!;
    await accept({
      ...accepted,
      productAmount: "3.00",
      lines: [
        { ...line, unitPriceAmount: "1.00" },
        {
          ...line,
          productId: "prod_2",
          quantity: 1,
          unitPriceAmount: "1.00",
          saleKey: { ...line.saleKey, orderLineIdentity: "line-2" },
        },
      ],
    });
    expect((await store.readAll())[0]?.payload.packagePlan).toMatchObject({
      missingProductIds: ["prod_2"],
      packages: [],
      postagePolicySnapshot: {
        signatureRequired: true,
        signatureReasons: ["product-type-requires-signature"],
        shippingEvidenceTier: "signature-confirmed",
      },
    });
  });

  it("flags a provider change after attachment but leaves delivered records terminal", async () => {
    const { accept, store, status } = setup();
    await accept();
    const created = (await store.readAll())[0]!;
    const append = (suffix: string) =>
      store.appendToStream({
        streamId: created.streamId,
        expectedVersion: "any",
        context: {
          tenantId: created.tenantId,
          audit: { forAccountId: created.forAccountId, performedByUserId: created.performedByUserId },
        },
        events: [
          {
            eventType: `fulfillment.channel-fulfillment-record.${suffix}`,
            payload: { channelFulfillmentRecordId: channelFulfillmentRecordId(accepted) },
          },
        ],
      });
    await append("label-attached");
    await status("cancelled");
    await status("cancelled");
    await append("delivered");
    await status("refunded");
    expect((await store.readAll()).map((e) => e.eventType)).toEqual(
      ["created", "label-attached", "provider-change-flagged", "delivered"].map(
        (suffix) => `fulfillment.channel-fulfillment-record.${suffix}`,
      ),
    );
  });

  it("commits a single immutable plan and seller-scoped origin even after the location changes", async () => {
    const { accept, store, resolvers } = setup();
    await accept();
    resolvers.storageLocationShipFromResolver.mockResolvedValue(null);
    await accept();
    const events = await store.readAll();
    expect(events).toHaveLength(1);
    expect(resolvers.storageLocationShipFromResolver).toHaveBeenCalledExactlyOnceWith("loc_1", accepted.accountId);
    expect(events[0]).toMatchObject({
      eventType: "fulfillment.channel-fulfillment-record.created",
      tenantId: "tnt_1",
      payload: {
        sellerAccountId: accepted.accountId,
        lines: accepted.lines,
        productAmount: "500.00",
        shippingAmount: "2.50",
        currencyCode: "USD",
        shipTo: accepted.shipTo,
        origins: [{ storageLocationId: "loc_1", shipFrom: { city: "Austin" } }],
        packagePlan: {
          missingProductIds: ["prod_1"],
          letterEligibility: { eligible: false, reasons: ["missing-product-measures"] },
          postagePolicySnapshot: { signatureRequired: true, insuranceRequired: true, insuredValueAmount: "500.00" },
        },
      },
    });
  });

  it("retries resolver failures without committing a fallback and flags a missing origin", async () => {
    const { accept, store, resolvers } = setup();
    resolvers.productMeasureResolver.mockRejectedValueOnce(new Error("offline"));
    await expect(accept()).rejects.toMatchObject({ projectionFailureKind: "transient" });
    expect(await store.readAll()).toHaveLength(0);
    resolvers.storageLocationShipFromResolver.mockResolvedValue(null);
    resolvers.postagePolicyResolver.mockResolvedValue({
      ...defaultPostagePolicy,
      signatureRequiredShippingOptions: [],
    });
    await accept({ ...accepted, shippingOption: "priority", productAmount: "1.00" });
    expect((await store.readAll())[0]?.payload).toMatchObject({
      origins: [{ storageLocationId: "loc_1", shipFrom: null }],
      exceptions: ["ship-from-unresolved", "missing-product-measures"],
      packagePlan: { postagePolicySnapshot: { signatureRequired: true, insuranceRequired: false } },
    });
  });

  it.each(["cancelled", "refunded"] as const)(
    "keeps a %s record terminal (refund is a synthetic control)",
    async (value) => {
      const { accept, store, status } = setup();
      await accept();
      await status(value);
      await status(value);
      await status("active");
      await accept();
      expect((await store.readAll()).map((event) => event.eventType)).toEqual([
        "fulfillment.channel-fulfillment-record.created",
        "fulfillment.channel-fulfillment-record.cancelled",
      ]);
      expect(statusDecision("label-attached", value)).toBe("provider-change-flagged");
      expect(statusDecision("dispatched", value)).toBe("provider-change-flagged");
      expect(statusDecision("delivered", value)).toBeNull();
      expect(statusDecision("cancelled", value)).toBeNull();
    },
  );

  it("quarantines tenant drift once without refreshing the plan", async () => {
    const { accept, store, resolvers } = setup();
    await accept();
    await accept(accepted, "tnt_2");
    await accept();
    await accept(accepted, "tnt_2");
    expect((await store.readAll()).map((event) => event.eventType)).toEqual([
      "fulfillment.channel-fulfillment-record.created",
      "fulfillment.channel-fulfillment-record.quarantined",
    ]);
    expect(resolvers.postagePolicyResolver).toHaveBeenCalledOnce();
    expect(channelFulfillmentRecordId(accepted)).not.toBe(
      channelFulfillmentRecordId({ ...accepted, providerKey: "other" }),
    );
  });
});
