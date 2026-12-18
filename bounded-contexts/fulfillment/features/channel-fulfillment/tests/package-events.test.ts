import { describe, expect, it } from "vitest";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  appendChannelPackageEvent,
  channelPackageStream,
  packageDispatchedEvent,
  packagePackedEvent,
} from "../integrations/package-events";
import { applyChannelPackageEvent } from "../read-model/package-projection";
import { attachChannelPackageLabel, createChannelPackage, packAllChannelPackage } from "../domain/package-shipping";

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
      members: [
        { recordId: "cfr_1", kind: "tracking" },
        { recordId: "cfr_2", kind: "shipped-no-tracking" },
      ],
    });
  });
});
