// Fulfillment's sales-channel contribution to the Seller Desk attention queue: what a seller's
// TCGplayer and eBay orders still need before they are out of the door. One item per kind of work,
// counted for the whole account, each opening the shipping page that does it.

import {
  buildSellerAttentionItem,
  type SellerAttentionContext,
  type SellerAttentionItem,
  type SellerAttentionSource,
} from "@chase-sets/seller-attention-queue";
import type { FulfillmentServices } from "../../../support/runtime-support/services";
import type { ChannelShippingWork } from "../api/postage";

/** In the order a seller finishes a day: packages to mark shipped, orders to ship, orders to fix. */
export function toChannelOrderAttentionItems(
  work: ChannelShippingWork,
  context: SellerAttentionContext,
): readonly SellerAttentionItem[] {
  return (
    [
      ["channel-packages-to-ship", work.toShipCount],
      ["channel-orders-ready", work.orderCount],
      ["channel-orders-blocked", work.blockedCount],
    ] as const
  )
    .filter(([, count]) => count > 0)
    .map(([code, count]) =>
      buildSellerAttentionItem({
        source: "fulfillment-channel-orders",
        entityId: code,
        severity: "warning",
        summary: { code, params: { count } },
        observedAt: context.now,
      }),
    );
}

/** `getFulfillmentServices` is read on every load: the host composes its sources before its services. */
export function createChannelOrderAttentionSource(getFulfillmentServices: () => unknown): SellerAttentionSource {
  return {
    id: "fulfillment-channel-orders",
    load: async (context) => {
      const services = getFulfillmentServices() as Pick<FulfillmentServices, "channelFulfillment"> | undefined;
      if (!services) throw new Error("Fulfillment services are not composed on this host.");
      const work = await services.channelFulfillment.postage.work(context.accountId);
      if (!work) throw new Error("Channel orders could not be read.");
      return toChannelOrderAttentionItems(work, context);
    },
  };
}
