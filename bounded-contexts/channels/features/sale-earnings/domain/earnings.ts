/** Where an order was sold: a connected channel, or Chase Sets itself. */
export type SaleChannel = "tcgplayer" | "ebay" | "chase-sets";

/** One order as its channel reported it. Money is in US cents, and null when the channel did not say. */
export type ChannelSale = Readonly<{
  channel: SaleChannel;
  orderNumber: string;
  soldAt: string;
  quantity: number;
  gross: number | null;
  fees: number | null;
  refund: number | null;
}>;

/** What is not known about a sale, in the order a seller can act on it. */
export const earningsParts = ["total", "refund", "fees", "postage", "cost"] as const;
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

export type SaleEarnings = ChannelSale &
  Readonly<{
    postage: number | null;
    /** The postage is what the seller says a stamped letter costs, not a label's price. */
    stamped: boolean;
    cost: number | null;
    /** What is left after every part that is known. Null when the channel did not say what the order came to. */
    earned: number | null;
    missing: readonly EarningsPart[];
    /** A cost or postage the seller estimated, or a refund, after which fees or cards may have come back. */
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

/** TCGplayer and eBay both ask for tracking from here, which a stamp does not have. */
const trackedFromCents = 5_000;
/** The most cards that fit the thickness of one letter. */
const maxLetterCards = 20;

/** Whether an order could have gone out as one stamped letter. */
export function fitsStampedLetter({ gross, quantity }: ChannelSale): boolean {
  return gross !== null && gross < trackedFromCents && quantity <= maxLetterCards;
}

export function saleEarnings(sale: ChannelSale, postage: number | null, cost: SaleCost, stamped = false): SaleEarnings {
  const { gross, fees, refund } = sale;
  const known = { total: gross, refund, fees, postage, cost: cost.cents };
  return {
    ...sale,
    postage,
    stamped,
    cost: cost.cents,
    earned: gross === null ? null : gross - (refund ?? 0) - (fees ?? 0) - (postage ?? 0) - (cost.cents ?? 0),
    missing: earningsParts.filter((part) => known[part] === null),
    estimated: cost.estimated || stamped || (refund ?? 0) > 0,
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
