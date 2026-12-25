import { describe, expect, it } from "vitest";
import { tcgplayerSaleKey } from "../../tcgplayer-orders/domain/contracts";
import { acceptedChannelSkus } from "../read-model/pick-sales";

describe("the SKU an accepted line sold", () => {
  const order = { connectionId: "connection-1", externalOrderReference: "order-1" };
  const saleKey = tcgplayerSaleKey("account-1", order.connectionId, order.externalOrderReference, {
    productId: "204",
    skuId: "5001",
    quantity: 1,
    unitPriceAmount: "",
  });
  const line = { ...order, saleKey, inventoryItemId: null, storageLocationId: "loc_1", quantity: 1 };

  it("comes from the sale itself, and only for the seller and order it names", () => {
    expect(acceptedChannelSkus("account-1", [line])).toEqual(["5001"]);
    expect(
      acceptedChannelSkus("account-1", [
        { ...line, externalOrderReference: "order-2" },
        { ...line, saleKey: { ...saleKey, orderLineIdentity: "not json" } },
        { ...line, saleKey: { ...saleKey, providerKey: "ebay" } },
      ]),
    ).toEqual([null, null, ""]);
    expect(acceptedChannelSkus("account-2", [line])).toEqual([null]);
  });
});
