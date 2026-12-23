import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { centsToMoneyAmount, MONEY_AMOUNT_MAX_CENTS, moneyToCents } from "@chase-sets/primitives/money";
import { admitConnectorInbound } from "../../connector-feed/read-model/inbound";
import {
  composeChannelOrderFulfillmentInbound,
  FulfillmentObservationRefusal,
  unrecognizedOrderValue,
  type ChannelOrderFulfillmentLine,
  type ChannelOrderFulfillmentObservation,
} from "../../order-fulfillment-observations/domain/contracts";
import { composeAbsorbedOrder } from "../domain/absorption";
import { tcgplayerSaleKey } from "../domain/contracts";
import type { HistoricalOrder, HistoryResult, OrderShipping } from "../domain/history";

type Scope = Readonly<{ connectionId: string; accountId: string }>;

const statusValues: Readonly<Record<HistoricalOrder["status"], string>> = {
  ready: "Ready to Ship",
  processing: "Processing",
  shipped: "Shipped - In Transit",
  delivered: "Shipped - Delivered",
  completed: "Completed - Paid",
  cancelled: "Canceled",
  other: unrecognizedOrderValue,
};

/**
 * Hands an order whose sale is recorded here to packing, in the transaction that keeps its detail:
 * the whole order while it waits to ship, and only its new status once it was asked about before.
 * An order that cannot be packed here never holds up the reading of the others, and is not asked
 * about again until its summary changes: the same answer cannot be packed either.
 */
export async function handOverOrder(
  db: PgQueryable,
  scope: Scope,
  detail: Extract<HistoryResult, { kind: "detail" }>,
  askedBefore: boolean,
  now: Date,
): Promise<void> {
  const { order, shipping } = detail;
  const [sold] = (
    await db.query<{ revision: number }>(
      `SELECT revision FROM channel_order_history WHERE account_id=$1 AND order_number=$2 AND EXISTS (
         SELECT 1 FROM channel_order_observations WHERE account_id=$1 AND connection_id=$3 AND order_reference=$2)`,
      [scope.accountId, order.orderNumber, scope.connectionId],
    )
  ).rows;
  if (!sold) return;
  const admit = async (observation: ChannelOrderFulfillmentObservation) =>
    (await admitConnectorInbound(
      db,
      scope.connectionId,
      await composeChannelOrderFulfillmentInbound(observation),
      now.toISOString(),
    )) !== null;
  const identity = {
    version: 1,
    providerKey: "tcgplayer",
    externalOrderReference: order.orderNumber,
    providerOrderStatus: { surface: "detail", value: statusValues[order.status] },
  } as const;
  const whole = order.status === "ready" && shipping ? wholeOrder(scope, order, shipping) : null;
  if (whole) {
    try {
      if (await admit({ ...identity, ...whole })) return;
    } catch (error) {
      if (!(error instanceof FulfillmentObservationRefusal)) throw error;
    }
  }
  if (askedBefore) await admit({ ...identity, variant: "status-only", revision: String(sold.revision) });
}

/**
 * Null when TCGplayer does not say which item a line sold, which the seller is asked to check with
 * the sale, or when no amount can hold the total.
 */
function wholeOrder(scope: Scope, order: HistoricalOrder, shipping: OrderShipping) {
  const lines: ChannelOrderFulfillmentLine[] = [];
  let product = 0n;
  for (const line of composeAbsorbedOrder(order).lines) {
    const { productId, skuId, quantity, unitPriceAmount } = line;
    if (productId === null || skuId === null) return null;
    product += moneyToCents(unitPriceAmount) * BigInt(quantity);
    const { orderLineIdentity } = tcgplayerSaleKey(scope.accountId, scope.connectionId, order.orderNumber, line);
    lines.push({ productId, skuId, providerOrderLineIdentity: orderLineIdentity, quantity, unitPriceAmount });
  }
  if (product > MONEY_AMOUNT_MAX_CENTS) return null;
  return {
    variant: "full",
    orderedAt: order.soldAt,
    providerShippingType: { surface: "detail", value: shipping.type },
    shipTo: shipping.shipTo,
    lines,
    productAmount: centsToMoneyAmount(product),
    shippingAmount: centsToMoneyAmount(BigInt(order.shipping ?? 0)),
    currency: { code: "USD", provenance: "tcgplayer-constant" },
  } as const;
}
