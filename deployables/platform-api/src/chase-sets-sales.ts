import type { ChaseSetsSale } from "@chase-sets/channels/server";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { readShippedOrderStock } from "@chase-sets/inventory/server";
import { readPaidSales } from "@chase-sets/ordering/server";
import { readSaleCharges } from "@chase-sets/settlement/server";

/** A seller's paid Chase Sets orders for Channels' sale earnings: each owner is asked for the part it holds. */
export function createChaseSetsSalesReader(
  pools: Readonly<{ ordering: PgQueryable; settlement: PgQueryable; inventory: PgQueryable }>,
) {
  return async (
    input: Readonly<{ accountId: string; days: number; limit: number }>,
  ): Promise<readonly ChaseSetsSale[]> => {
    const { accountId, days, limit } = input;
    const paid = await readPaidSales(pools.ordering, { sellerAccountId: accountId, days, limit });
    const orderIds = paid.map((sale) => sale.orderId);
    const [charges, stock] = await Promise.all([
      readSaleCharges(pools.settlement, { sellerAccountId: accountId, orderIds }),
      readShippedOrderStock(pools.inventory, accountId, orderIds),
    ]);
    const taken = new Map<string, (typeof stock)[number][]>();
    for (const reduction of stock) {
      const order = taken.get(reduction.orderId);
      if (order) order.push(reduction);
      else taken.set(reduction.orderId, [reduction]);
    }
    return paid.map(({ orderId, orderNumber, paidAt, quantity, gross, fees }) => {
      const reductions = taken.get(orderId) ?? [];
      const lines = reductions.map(({ itemId, eventId }) => ({ itemId, eventId, complete: true }));
      const units = reductions.reduce((total, reduction) => total + reduction.quantity, 0);
      const { refund, postage } = charges.get(orderId)!;
      // Stock is taken when the order ships. Until all of it is, the null keeps the cost unknown.
      return {
        orderNumber,
        soldAt: paidAt,
        quantity,
        gross,
        fees,
        refund,
        postage,
        lines: units === quantity ? lines : [...lines, null],
      };
    });
  };
}
