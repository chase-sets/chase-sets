import { beforeEach, describe, expect, it, vi } from "vitest";
import * as inventoryServer from "@chase-sets/inventory/server";
import * as orderingServer from "@chase-sets/ordering/server";
import * as settlementServer from "@chase-sets/settlement/server";
import { createChaseSetsSalesReader } from "../src/chase-sets-sales";

const pool = (name: string) => ({ name, query: vi.fn() });
const pools = { ordering: pool("ordering"), settlement: pool("settlement"), inventory: pool("inventory") };
const paid = (orderId: string, quantity: number) => ({
  orderId,
  orderNumber: orderId.toUpperCase(),
  paidAt: "2026-12-20T12:00:00.000Z",
  quantity,
  gross: 2499,
  fees: 220,
});
const taken = (orderId: string, eventId: string, quantity: number) => ({ orderId, itemId: "inv_1", eventId, quantity });
const line = (eventId: string) => ({ itemId: "inv_1", eventId, complete: true });

describe("a seller's own Chase Sets sales", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("asks each owner for its part, and leaves the cost open until every unit left stock", async () => {
    const orders = [paid("ord_shipped", 3), paid("ord_part", 2), paid("ord_waiting", 1)];
    const readPaidSales = vi.spyOn(orderingServer, "readPaidSales").mockResolvedValue(orders);
    const readSaleCharges = vi.spyOn(settlementServer, "readSaleCharges").mockResolvedValue(
      new Map([
        ["ord_shipped", { refund: 500, postage: 501 }],
        ["ord_part", { refund: 0, postage: 501 }],
        ["ord_waiting", { refund: 0, postage: null }],
      ]),
    );
    const readShippedOrderStock = vi
      .spyOn(inventoryServer, "readShippedOrderStock")
      .mockResolvedValue([
        taken("ord_shipped", "evt_1", 2),
        taken("ord_shipped", "evt_2", 1),
        taken("ord_part", "evt_3", 1),
      ]);

    const sales = await createChaseSetsSalesReader(pools)({ accountId: "acc_1", days: 30, limit: 10 });

    const amounts = { soldAt: "2026-12-20T12:00:00.000Z", gross: 2499, fees: 220 };
    expect(sales).toEqual([
      {
        orderNumber: "ORD_SHIPPED",
        quantity: 3,
        ...amounts,
        refund: 500,
        postage: 501,
        lines: [line("evt_1"), line("evt_2")],
      },
      { orderNumber: "ORD_PART", quantity: 2, ...amounts, refund: 0, postage: 501, lines: [line("evt_3"), null] },
      { orderNumber: "ORD_WAITING", quantity: 1, ...amounts, refund: 0, postage: null, lines: [null] },
    ]);
    const orderIds = orders.map((order) => order.orderId);
    expect(readPaidSales).toHaveBeenCalledWith(pools.ordering, { sellerAccountId: "acc_1", days: 30, limit: 10 });
    expect(readSaleCharges).toHaveBeenCalledWith(pools.settlement, { sellerAccountId: "acc_1", orderIds });
    expect(readShippedOrderStock).toHaveBeenCalledWith(pools.inventory, "acc_1", orderIds);
  });
});
