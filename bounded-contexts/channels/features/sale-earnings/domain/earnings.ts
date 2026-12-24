import type { HistoricalOrder } from "../../tcgplayer-orders/domain/history";

/** What is not known about a sale, in the order a seller can act on it. */
export const earningsParts = ["total", "fees", "postage", "cost"] as const;
export type EarningsPart = (typeof earningsParts)[number];

/** What the cards of a sale cost. Null cents: at least one card's cost is not known. */
export type SaleCost = Readonly<{
  cents: number | null;
  estimated: boolean;
  /** A stock item whose cost the seller can still record. */
  uncostedItemId: string | null;
}>;

/** One stock reduction a sale's line made, and whether it covers every unit the line sold. */
export type SoldLine = Readonly<{ itemId: string; eventId: string; complete: boolean }>;

export type SaleEarnings = Readonly<{
  orderNumber: string;
  soldAt: string;
  quantity: number;
  gross: number | null;
  refund: number;
  fees: number | null;
  postage: number | null;
  cost: number | null;
  /** What is left after every part that is known. Null when TCGplayer did not say what the order came to. */
  earned: number | null;
  missing: readonly EarningsPart[];
  /** A cost the seller estimated, or a refund, whose fees TCGplayer may have returned since. */
  estimated: boolean;
  uncostedItemId: string | null;
}>;

/** What the cards of an order cost, from the stock its lines took. */
export function saleCost(
  lines: readonly (SoldLine | null)[],
  costs: ReadonlyMap<string, Readonly<{ cents: string | null; estimated: boolean }>>,
): SaleCost {
  let cents: number | null = lines.length ? 0 : null;
  let estimated = false;
  let uncostedItemId: string | null = null;
  for (const line of lines) {
    const cost = line ? costs.get(line.eventId) : undefined;
    if (line && cost?.cents === null) uncostedItemId ??= line.itemId;
    if (!line?.complete || cost === undefined || cost.cents === null) cents = null;
    else if (cents !== null) cents += Number(cost.cents);
    estimated ||= cost?.estimated === true;
  }
  return { cents, estimated: cents !== null && estimated, uncostedItemId };
}

export function saleEarnings(order: HistoricalOrder, postage: number | null, cost: SaleCost): SaleEarnings {
  const { gross, fees } = order;
  const refund = order.refund ?? 0;
  const known = { total: gross, fees, postage, cost: cost.cents };
  return {
    orderNumber: order.orderNumber,
    soldAt: order.soldAt,
    quantity: order.lines.reduce((count, line) => count + line.quantity, 0),
    gross,
    refund,
    fees,
    postage,
    cost: cost.cents,
    earned: gross === null ? null : gross - refund - (fees ?? 0) - (postage ?? 0) - (cost.cents ?? 0),
    missing: earningsParts.filter((part) => known[part] === null),
    estimated: cost.estimated || refund > 0,
    uncostedItemId: cost.uncostedItemId,
  };
}

/** The period's total. A sale with a missing part is counted as left out and never as zero. */
export function summarizeEarnings(sales: readonly SaleEarnings[]) {
  const complete = sales.filter((sale) => sale.missing.length === 0);
  const sum = (part: "gross" | "refund" | "fees" | "postage" | "cost" | "earned") =>
    complete.reduce((total, sale) => total + (sale[part] ?? 0), 0);
  return {
    orderCount: sales.length,
    completeCount: complete.length,
    /** How many of the sales left out lack each part. One sale can lack several. */
    missing: Object.fromEntries(
      earningsParts.map((part) => [part, sales.filter((sale) => sale.missing.includes(part)).length]),
    ) as Readonly<Record<EarningsPart, number>>,
    gross: sum("gross"),
    refund: sum("refund"),
    fees: sum("fees"),
    postage: sum("postage"),
    cost: sum("cost"),
    earned: sum("earned"),
    estimated: complete.some((sale) => sale.estimated),
  };
}
