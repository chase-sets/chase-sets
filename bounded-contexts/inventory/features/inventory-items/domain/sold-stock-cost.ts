import type { InventoryReceiptFact } from "@chase-sets/event-core/public-event-payloads";

/** One change to an item's stock, in the order it happened. Stock that came in carries its receipt. */
export type StockMovement = Readonly<{
  eventId: string;
  quantity: number;
  /** The receipt at its latest corrected cost, or null when none was recorded. */
  receipt: InventoryReceiptFact | null;
}>;

/** What the units of one stock reduction cost. Null cents: at least one unit's cost was never recorded. */
export type SoldStockCost = Readonly<{ cents: string | null; estimated: boolean }>;

type Layer = { quantity: number; unitCents: bigint | null; estimated: boolean };

function layersOf({ quantity, receipt }: StockMovement): Layer[] {
  if (!receipt || receipt.status === "unknown" || receipt.currencyCode !== "USD")
    return [{ quantity, unitCents: null, estimated: false }];
  return receipt.allocation.map((part) => ({
    quantity: part.quantity,
    unitCents: BigInt(part.unitCents),
    estimated: receipt.status === "estimated",
  }));
}

/**
 * What each asked-for reduction of one item cost, taking the oldest stock first. Every reduction uses
 * up stock, whatever its reason, so a sale never takes units that had already left.
 */
export function soldStockCosts(
  movements: readonly StockMovement[],
  asked: ReadonlySet<string>,
): ReadonlyMap<string, SoldStockCost> {
  const layers: Layer[] = [];
  const costs = new Map<string, SoldStockCost>();
  let oldest = 0;
  for (const movement of movements) {
    if (movement.quantity > 0) {
      layers.push(...layersOf(movement));
      continue;
    }
    let left = -movement.quantity;
    let cents: bigint | null = 0n;
    let estimated = false;
    while (left > 0) {
      const layer = layers[oldest];
      if (!layer) {
        cents = null;
        break;
      }
      const taken = Math.min(left, layer.quantity);
      cents = cents === null || layer.unitCents === null ? null : cents + layer.unitCents * BigInt(taken);
      estimated ||= layer.estimated;
      layer.quantity -= taken;
      left -= taken;
      if (layer.quantity === 0) oldest += 1;
    }
    if (asked.has(movement.eventId))
      costs.set(movement.eventId, cents === null ? { cents, estimated: false } : { cents: String(cents), estimated });
  }
  return costs;
}
