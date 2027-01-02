import { createHash } from "node:crypto";
import { parseTypedId } from "@chase-sets/primitives/typed-ids";

/** One hold for a sale and the item its caller names, however often it is asked for. The hold can sit on a later item. */
export function channelSaleHoldId(channelSaleId: string, itemId: string) {
  const digest = createHash("sha256")
    .update(JSON.stringify({ schema: "inventory.channel-sale-hold.v1", channelSaleId, itemId }))
    .digest("hex")
    .slice(0, 32);
  return parseTypedId(`hld_channel_${digest}`, "hld");
}
