import { describe, expect, it } from "vitest";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  appendChannelPackageEvent,
  channelPackageStream,
  packageDispatchedEvent,
  packagePackedEvent,
  packageWriteBackRetryQueuedEvent,
} from "../integrations/package-events";
import { applyChannelPackageEvent } from "../read-model/package-projection";
import {
  attachChannelPackageLabel,
  createChannelPackage,
  dispatchChannelPackage,
  packAllChannelPackage,
  recordPackageWriteBack,
} from "../domain/package-shipping";
import { buildChannelTrackingWriteBackHandlers } from "../integrations/tracking-writeback";

const context: EventStoreContext = {
  tenantId: "tnt_1",
  audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
};

function pkg() {
  return createChannelPackage({
    packageId: "pkg_1",
    sellerAccountId: "acc_1",
    tenantId: "tnt_1",
    members: [
      {
        recordId: "cfr_1",
        externalOrderReference: "order-1",
        connectionId: "conn_1",
        providerKey: "tcgplayer",
        trackingEligible: true,
        lines: [{ lineId: "line-1", quantity: 1, packedQuantity: 0 }],
      },
      {
        recordId: "cfr_2",
        externalOrderReference: "order-2",
        connectionId: "conn_1",
        providerKey: "tcgplayer",
        trackingEligible: false,
        lines: [{ lineId: "line-2", quantity: 2, packedQuantity: 0 }],
      },
    ],
    purchase: {
      recordId: "cfr_1",
      orders: [{ recordId: "cfr_1", externalOrderReference: "order-1" }],
      state: "bought",
    },
  });
}

describe("channel package lifecycle events", () => {
  it("uses the postage purchase package and projects one pack event for every member", async () => {
    const store = createInMemoryEventStore().eventStore;
    const packed = packagePackedEvent(pkg(), {
      batchId: "batch_1",
      at: "2026-12-17T00:00:00.000Z",
      packageVersion: 1,
      mode: "all",
    });
    const stored = await appendChannelPackageEvent(store, {
      packageId: "pkg_1",
      expectedVersion: "no_stream",
      context,
      event: packed,
    });
    expect(stored[0]?.streamId).toBe(channelPackageStream("pkg_1"));
    const model = applyChannelPackageEvent(null, stored[0] as never);
    expect(model.packing).toBe("packed");
    expect(model.purchaseRecordId).toBe("cfr_1");
    expect(model.members.map((member) => member.externalOrderReference)).toEqual(["order-1", "order-2"]);
  });

  it("dispatches one tracking write-back and a shipped-without-tracking intent", () => {
    const packed = packAllChannelPackage(pkg(), "2026-12-17T00:00:00.000Z");
    const labeled = attachChannelPackageLabel(packed, {
      mode: "production",
      labelReference: "lbl_1",
      labelDocumentUrl: "https://labels.test/lbl_1.pdf",
      trackingIdentifier: "9400-1",
      publicTrackingUrl: "https://track.easypost.com/track/v1/trk_1",
      carrierName: "USPS",
      labelOrder: 1,
    });
    const result = packageDispatchedEvent(labeled, {
      batchId: "batch_1",
      at: "2026-12-17T00:01:00.000Z",
      packageVersion: 2,
      attemptKey: "dispatch_1",
    });
    expect(result.intents).toHaveLength(1);
    expect(result.intents[0]?.recordId).toBe("cfr_1");
    expect(result.event.payload).toMatchObject({
      labelReference: "lbl_1",
      publicTrackingUrl: "https://track.easypost.com/track/v1/trk_1",
      members: [
        { recordId: "cfr_1", kind: "tracking" },
        { recordId: "cfr_2", kind: "shipped-no-tracking" },
      ],
    });
  });

  it("keeps EasyPost's link, and nothing of the barcode, when a refused letter is queued again", () => {
    const retried = (link: { publicTrackingUrl?: string | null }) => {
      const letter = createChannelPackage({
        packageId: "pkg_letter",
        sellerAccountId: "acc_1",
        tenantId: "tnt_1",
        members: [
          {
            recordId: "cfr_letter",
            externalOrderReference: "order-letter",
            connectionId: "conn_1",
            providerKey: "tcgplayer",
            trackingEligible: false,
            mailpieceClass: "letter",
            orderValueCents: 4999,
            lines: [{ lineId: "line-1", quantity: 1, packedQuantity: 0 }],
          },
        ],
      });
      const labeled = attachChannelPackageLabel(packAllChannelPackage(letter, "2026-12-17T00:00:00.000Z"), {
        mode: "production",
        labelReference: "lbl_letter",
        labelDocumentUrl: null,
        trackingIdentifier: "0070000000000000000",
        ...link,
        carrierName: "USPS",
        labelOrder: 1,
      });
      const dispatched = dispatchChannelPackage(labeled, "2026-12-17T00:01:00.000Z", "attempt_letter").package;
      const refused = recordPackageWriteBack(dispatched, {
        recordId: "cfr_letter",
        labelReference: "lbl_letter",
        attemptKey: "attempt_letter:cfr_letter",
        kind: "shipped-no-tracking",
        state: "rejected",
        reason: "provider-rejected",
        at: "2026-12-17T00:02:00.000Z",
      });
      return packageWriteBackRetryQueuedEvent(refused, {
        batchId: "batch_1",
        packageVersion: 4,
        recordId: "cfr_letter",
        attemptKey: "retry_letter",
        at: "2026-12-17T00:03:00.000Z",
      }).event!.payload;
    };
    const publicTrackingUrl = "https://track.easypost.com/track/v1/trk_1";
    const linked = retried({ publicTrackingUrl });
    expect(linked).toMatchObject({ kind: "shipped-no-tracking", attemptKey: "retry_letter", publicTrackingUrl });
    expect(linked).not.toHaveProperty("trackingIdentifier");
    expect(linked).not.toHaveProperty("carrierName");
    expect(retried({ publicTrackingUrl: null })).toMatchObject({ publicTrackingUrl: null });
    expect(retried({})).not.toHaveProperty("publicTrackingUrl");
  });

  it("accepts a settled report for a seller retry attempt", async () => {
    const { eventStore: store } = createInMemoryEventStore();
    const dispatched = {
      eventType: "fulfillment.channel-package.dispatched" as const,
      payload: {
        packageId: "pkg_1",
        batchId: "batch_1",
        purchaseRecordId: "cfr_1",
        sellerAccountId: "acc_1",
        occurredAt: "2026-12-17T00:01:00.000Z",
        packageVersion: 1,
        labelReference: "lbl_1",
        trackingIdentifier: "9400-1",
        carrierName: "USPS" as const,
        providerMode: "production" as const,
        members: [
          {
            recordId: "cfr_1",
            externalOrderReference: "order-1",
            connectionId: "conn_1",
            providerKey: "tcgplayer",
            kind: "tracking" as const,
            attemptKey: "dispatch:cfr_1",
            state: "rejected" as const,
            reason: "connector-capability-unavailable",
            lines: [],
          },
        ],
      },
    };
    const retry = {
      eventType: "fulfillment.channel-package.write-back-retry-queued" as const,
      payload: {
        ...dispatched.payload,
        recordId: "cfr_1",
        externalOrderReference: "order-1",
        labelReference: "lbl_1",
        attemptKey: "retry:cfr_1",
        kind: "tracking" as const,
        connectionId: "conn_1",
        providerKey: "tcgplayer",
        carrierName: "USPS",
        trackingIdentifier: "9400-1",
      },
    };
    await store.appendToStream({
      streamId: channelPackageStream("pkg_1"),
      expectedVersion: "no_stream",
      wakeSourceContextName: "fulfillment",
      context,
      events: [dispatched, retry],
    });
    const append = store.appendToStream.bind(store);
    const handlers = buildChannelTrackingWriteBackHandlers(store, append);
    await handlers["channels.tracking-writeback.reported"]!(
      buildTransportEvent(
        "channels.tracking-writeback.reported",
        {
          operationId: "op_retry",
          connectionId: "conn_1",
          sellerAccountId: "acc_1",
          packageId: "pkg_1",
          recordId: "cfr_1",
          externalOrderReference: "order-1",
          labelReference: "lbl_1",
          attemptKey: "retry:cfr_1",
          state: "applied",
          occurredAt: "2026-12-17T00:02:00.000Z",
        },
        context,
      ),
    );
    const events = await store.readStream({ streamId: channelPackageStream("pkg_1") });
    expect(events.at(-1)?.eventType).toBe("fulfillment.channel-package.write-back-recorded");
    expect(events.at(-1)?.payload).toMatchObject({ attemptKey: "retry:cfr_1", state: "applied" });
  });
});
