import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PostageLabelProvider } from "@chase-sets/postage-labels";
import { createFulfillmentReturnShipmentRuntime, returnShipmentStreamId } from "./runtime";

const context: EventStoreContext = {
  tenantId: "tnt_identity" as never,
  audit: { performedByUserId: "usr_identity_system" as never, forAccountId: "acc_identity_system" as never },
};
const address = {
  name: "Buyer",
  line1: "2 Market St",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
};
const lapsed = "2026-06-11T00:00:00.000Z";

describe("return shipments whose shipping window lapsed", () => {
  it("expires the others when one label cannot be voided, and that one once it can", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const due = ["rsh_1", "rsh_2", "rsh_3"];
    const refundUspsShipment = vi.fn<NonNullable<PostageLabelProvider["refundUspsShipment"]>>(
      async ({ providerShipmentId }) => {
        if (providerShipmentId === "ps_rsh_1") throw new Error("2 Market St");
        return { status: "submitted", refundReference: `refund_${providerShipmentId}` };
      },
    );
    const services = createFulfillmentReturnShipmentRuntime({
      eventStore,
      unidentifiedPackageEventStore: eventStore,
      db: {
        query: async (sql: string) => ({
          rows: sql.includes("ship_by_deadline_at <= $1")
            ? due.map((return_shipment_id) => ({ return_shipment_id }))
            : [{ operation_reserved: true, status: "pending" }],
        }),
      } as never,
      postageLabelProvider: {
        providerName: "sandbox-usps",
        providerMode: "test",
        refundUspsShipment,
        purchaseUspsLabel: vi.fn(),
        voidLabel: vi.fn(),
      } as PostageLabelProvider,
    });
    for (const id of due) {
      const metadata = {
        correlationRemedyId: `rmd_${id}` as never,
        causationId: id,
        idempotencyKey: id,
        policyVersion: "return-policy-v1",
      };
      await services.commandHandler({
        streamId: returnShipmentStreamId(id),
        context,
        command: {
          type: "RequestReturnShipment",
          returnShipmentId: id as never,
          remedyId: `rmd_${id}` as never,
          supportRequestId: "sup_1" as never,
          orderId: "ord_1" as never,
          outboundShipmentId: "shp_1" as never,
          affectedOrderLineIds: ["oli_1"],
          returnDirective: "return-to-seller",
          shipFromSnapshot: address,
          destinationSnapshot: {
            destinationType: "seller",
            sellerAccountId: "acc_seller",
            snapshotVersion: "outbound-shipment-origin-v1",
            displayName: "Seller return",
            displayInstructions: "Use the provided label.",
            postalAddress: { ...address, name: "Seller" },
            region: "us",
            selectedAt: "2026-06-01T00:00:00.000Z",
          },
          packageRequirements: { weightOunces: 10, lengthInches: 9, widthInches: 6, heightInches: 2 },
          costPayer: "platform",
          costAllocationReference: null,
          shipByDeadlineAt: "2026-06-10T00:00:00.000Z",
          returnByDeadlineAt: "2026-06-20T00:00:00.000Z",
          metadata,
          requestedAt: "2026-06-01T00:00:00.000Z",
        },
      });
      // The third return never got a label, so there is nothing to void.
      if (id === "rsh_3") continue;
      await services.commandHandler({
        streamId: returnShipmentStreamId(id),
        context,
        command: {
          type: "MarkReturnShipmentLabelReady",
          carrierName: "USPS",
          trackingIdentifier: `9400-${id}`,
          labelProviderReference: `pl_${id}`,
          labelDocumentUrl: "https://sandbox.test/label.pdf",
          postageProviderName: "sandbox-usps",
          postageProviderMode: "test",
          postageProviderShipmentId: `ps_${id}`,
          postageProviderLabelId: `pl_${id}`,
          postageAmountCents: 499,
          estimatedPostageAmountCents: null,
          postageCurrency: "USD",
          metadata,
          readyAt: "2026-06-01T00:00:00.000Z",
        },
      });
    }
    const expired = () =>
      readAllEvents()
        .filter((event) => event.eventType === "fulfillment.return-shipment.expired.v1")
        .map((event) => (event.payload as { returnShipmentId: string }).returnShipmentId);

    expect(await services.sweepReturnShipmentDeadlines({ now: lapsed }, context)).toEqual({
      checked: 3,
      expired: 2,
      skipped: 0,
      problems: [{ returnShipmentId: "rsh_1", detail: "Error" }],
    });
    expect(expired()).toEqual(["rsh_2", "rsh_3"]);

    // A carrier refuses a label that was used, so the parcel may be on its way without a scan here yet.
    refundUspsShipment.mockResolvedValue({ status: "rejected", refundReference: null });
    expect(await services.sweepReturnShipmentDeadlines({ now: lapsed }, context)).toEqual({
      checked: 3,
      expired: 0,
      skipped: 2,
      problems: [
        {
          returnShipmentId: "rsh_1",
          detail: "The carrier refused to refund this return label, so its parcel may already be on the way.",
        },
      ],
    });
    expect(expired()).toEqual(["rsh_2", "rsh_3"]);
    expect(
      readAllEvents()
        .filter((event) => event.eventType === "fulfillment.return-shipment.label-voided.v1")
        .map((event) => (event.payload as { returnShipmentId: string }).returnShipmentId),
    ).toEqual(["rsh_2"]);

    refundUspsShipment.mockResolvedValue({ status: "submitted", refundReference: "refund_ps_rsh_1" });
    expect(await services.sweepReturnShipmentDeadlines({ now: lapsed }, context)).toEqual({
      checked: 3,
      expired: 1,
      skipped: 2,
      problems: [],
    });
    expect(expired()).toEqual(["rsh_2", "rsh_3", "rsh_1"]);
  });
});
