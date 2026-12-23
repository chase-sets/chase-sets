import { describe, expect, it, vi } from "vitest";
import { createFulfillmentObservationRuntime } from "../api/runtime";
import { fulfillmentFixture } from "./fixtures";

const { shipTo } = fulfillmentFixture();
const order = (connectionId: string, externalOrderReference: string) => ({ connectionId, externalOrderReference });

function setup(rows: readonly { position: number; ship_to: typeof shipTo | null }[]) {
  const askShipTo = vi.fn(async (_account: string, orders: readonly unknown[]) =>
    orders.map((_, index) => ({ ...shipTo, line1: `${index} Asked St` })),
  );
  const query = vi.fn(async () => ({ rows }));
  const { shippingAddresses } = createFulfillmentObservationRuntime({
    db: { query },
    eventStore: {},
    readAdmittedConnectorInboundEvents: vi.fn(),
    askShipTo,
  } as never);
  return { askShipTo, shippingAddresses };
}

describe("where channel orders ship", () => {
  it("answers in the order asked, from the seller's own reads or from the channel that keeps the address", async () => {
    const { askShipTo, shippingAddresses } = setup([
      { position: 1, ship_to: shipTo },
      { position: 2, ship_to: null },
      { position: 4, ship_to: { ...shipTo, country: "CA" } },
    ]);
    const orders = [
      order("ebay", "E1"),
      order("tcgplayer", "T1"),
      order("tcgplayer", "SHIPPED"),
      order("ebay", "E2"),
      order("tcgplayer", "ABROAD"),
    ];
    expect(await shippingAddresses("acc_1", orders)).toEqual([
      { ...shipTo, line1: "0 Asked St" },
      shipTo,
      null,
      { ...shipTo, line1: "1 Asked St" },
      null,
    ]);
    expect(askShipTo).toHaveBeenCalledExactlyOnceWith("acc_1", [orders[0], orders[3]]);
  });
  it("asks no channel when every address was already read", async () => {
    const { askShipTo, shippingAddresses } = setup([{ position: 0, ship_to: shipTo }]);
    expect(await shippingAddresses("acc_1", [order("tcgplayer", "T1")])).toEqual([shipTo]);
    expect(await shippingAddresses("acc_1", [])).toEqual([]);
    expect(askShipTo).not.toHaveBeenCalled();
  });
});
