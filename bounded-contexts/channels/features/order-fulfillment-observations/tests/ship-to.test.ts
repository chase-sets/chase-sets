import { describe, expect, it, vi } from "vitest";
import { createFulfillmentObservationRuntime } from "../api/runtime";
import { fulfillmentFixture } from "./fixtures";

const { shipTo } = fulfillmentFixture();
const order = (connectionId: string, externalOrderReference: string) => ({ connectionId, externalOrderReference });

const received_at = "2026-11-14T12:00:00.000Z";
type Row = { position: number; ship_to: typeof shipTo | null; received_at?: string | Date | null };

function setup(rows: readonly Row[]) {
  const askShipTo = vi.fn(async (_account: string, orders: readonly unknown[]) =>
    orders.map((_, index) => ({ ...shipTo, line1: `${index} Asked St` })),
  );
  const query = vi.fn(async () => ({ rows }));
  const { shippingAddresses, keptShippingAddress } = createFulfillmentObservationRuntime({
    db: { query },
    eventStore: {},
    readAdmittedConnectorInboundEvents: vi.fn(),
    askShipTo,
  } as never);
  return { askShipTo, query, shippingAddresses, keptShippingAddress };
}

describe("where channel orders ship", () => {
  it("answers in the order asked, from the seller's own reads or from the channel that keeps the address", async () => {
    const { askShipTo, shippingAddresses } = setup([
      { position: 1, ship_to: shipTo, received_at },
      { position: 2, ship_to: null, received_at: null },
      { position: 4, ship_to: { ...shipTo, country: "CA" }, received_at },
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
    const { askShipTo, shippingAddresses } = setup([{ position: 0, ship_to: shipTo, received_at }]);
    expect(await shippingAddresses("acc_1", [order("tcgplayer", "T1")])).toEqual([shipTo]);
    expect(await shippingAddresses("acc_1", [])).toEqual([]);
    expect(askShipTo).not.toHaveBeenCalled();
  });
  it("gives one kept address with when its read was received, and asks no channel for it", async () => {
    const kept = setup([{ position: 0, ship_to: shipTo, received_at: new Date(received_at) }]);
    expect(await kept.keptShippingAddress("acc_1", order("tcgplayer", "T1"))).toEqual({
      shipTo,
      receivedAt: received_at,
    });
    // The read is of the latest accepted full read, with the time its payload row was received.
    expect(String((kept.query.mock.calls[0] as unknown[])[0])).toContain("payload.received_at");
    // An order that no longer waits to ship, one sent abroad, and one whose channel keeps the address.
    for (const rows of [
      [{ position: 0, ship_to: null, received_at: null }],
      [{ position: 0, ship_to: { ...shipTo, country: "CA" }, received_at }],
      [],
    ] as const) {
      const none = setup(rows);
      expect(await none.keptShippingAddress("acc_1", order("ebay", "E1"))).toBeNull();
      expect(none.askShipTo).not.toHaveBeenCalled();
    }
  });
});
