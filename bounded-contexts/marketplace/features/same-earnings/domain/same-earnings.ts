import { buildPackagePlan, type PostagePolicy, type ProductMeasureSnapshot } from "@chase-sets/product-measures";

/**
 * Prices that leave a seller the same from a card on Chase Sets, TCGplayer and eBay. Amounts are whole cents and rates
 * are basis points. Everything a sale costs is counted for this one card: what a channel takes per order is shared out
 * by value, so the card carries its price divided by the value of the whole order.
 */
export const earningsChannels = ["chase-sets", "tcgplayer", "ebay"] as const;
export type EarningsChannel = (typeof earningsChannels)[number];
/** The channel whose price the seller or repricing sets. */
export type ReferenceChannel = Exclude<EarningsChannel, "chase-sets">;

export type ChannelFees = Readonly<{
  /** The day these figures were read, as YYYY-MM-DD. */
  asOf: string;
  /** Fees on the item's price alone, each with its own limit per item. */
  itemFees: readonly Readonly<{ bps: number; capMinor: number | null }>[];
  /** The fee on everything the buyer pays for the item: price, postage and tax. */
  totalFeeBps: number;
  /** The lower rate on the part of that amount above a limit. */
  totalFeeAbove: Readonly<{ aboveMinor: number; bps: number }> | null;
  /** The fixed fee per order, and the other one for orders whose total is above an amount. */
  orderFeeMinor: number;
  orderFeeAbove: Readonly<{ aboveMinor: number; amountMinor: number }> | null;
  /** The sales tax assumed for the buyer, since the channel's fees count it. */
  buyerTaxBps: number;
  /** What the buyer pays for postage, and from which order value nothing. */
  buyerPostage: Readonly<{ letterMinor: number; parcelMinor: number; freeFromMinor: number | null }>;
}>;

export type SameEarningsRules = Readonly<{
  /** The value of what buyers usually add to the same order. */
  restOfOrderMinor: number;
  /** The furthest another channel's price may go below the reference. */
  mostBelowBps: number;
  /** The seller's lowest price on every channel. */
  lowestPriceMinor: number | null;
  fees: Readonly<Record<ReferenceChannel, ChannelFees>>;
}>;

/** What Chase Sets takes from this Listing, and how an order with this card ships. */
export type ChaseSetsTerms = Readonly<{
  salesFeeBps: number;
  salesFeeFixedMinor: number;
  salesFeeCapMinor: number | null;
  shippingAllowanceBps: number;
  orderProtectionBps: number;
  /** Null when the card can't go in a letter. */
  letterMinor: number | null;
  /** Orders above this value go as a parcel. */
  letterUpToMinor: number;
  parcelMinor: number;
}>;

export type PriceLimit = "never-above-reference" | "most-below" | "lowest-price";

export type ChannelEarnings = Readonly<{
  priceMinor: number;
  /** Fees, buyer's postage and what is kept before the label, each to the nearest cent. */
  feesMinor: number;
  postageMinor: number;
  keepsMinor: number;
  /** What a buyer pays before tax for this card on its own. */
  aloneMinor: number;
  /** Why this price leaves more or less than the reference does. */
  limit: PriceLimit | null;
}>;

const WHOLE = 10_000n;
const HIGHEST_PRICE_MINOR = 100_000_000;
/** Above this price the other channels could need more than any price allowed. */
export const HIGHEST_REFERENCE_MINOR = 25_000_000;

/** One ten-thousandth of a cent, so that sharing an amount out never needs a fraction. */
type Points = bigint;
type Sale = Readonly<{ fees: Points; postage: Points; keeps: Points; buyerPays: Points }>;

/**
 * The price on every channel. `terms` are the Chase Sets terms of the units that are left, next to sell first: with
 * more than one, the Chase Sets price is the one that is enough for each of them.
 */
export function sameEarningsPrices(
  reference: Readonly<{ channel: ReferenceChannel; priceMinor: number }>,
  terms: readonly [ChaseSetsTerms, ...ChaseSetsTerms[]],
  rules: SameEarningsRules,
): Readonly<Record<EarningsChannel, ChannelEarnings>> {
  if (reference.priceMinor > HIGHEST_REFERENCE_MINOR) throw new RangeError("The price is too high to work from.");
  const rest = rules.restOfOrderMinor;
  const lowest = rules.lowestPriceMinor;
  // The seller's lowest price counts on the reference channel too, and everything else follows from there.
  const raised = lowest !== null && reference.priceMinor < lowest;
  const from = raised ? lowest : reference.priceMinor;
  const mostBelow = Math.max(1, from - Number((BigInt(from) * BigInt(rules.mostBelowBps)) / WHOLE));
  const floor = Math.max(mostBelow, lowest ?? 1);
  const floorLimit: PriceLimit = lowest !== null && lowest >= mostBelow ? "lowest-price" : "most-below";
  const on = (channel: ReferenceChannel, price: number, restOfOrder = rest): Sale =>
    saleOnChannel(price, restOfOrder, terms[0], rules.fees[channel]);
  const target = on(reference.channel, from).keeps;

  /** The lowest price from `start` that is enough on a channel. */
  const enough = (channel: EarningsChannel, start: number): number | null => {
    if (channel === "chase-sets") return lowestOnChaseSets(target, start, from, rest, terms);
    for (const [first, last] of stretches(rest, terms[0], rules.fees[channel])) {
      const found = lowestWhere(Math.max(first, start), last, (price) => on(channel, price).keeps >= target);
      if (found !== null) return found;
    }
    return null;
  };
  const priced = (channel: EarningsChannel): Readonly<{ priceMinor: number; limit: PriceLimit | null }> => {
    if (channel === reference.channel) return { priceMinor: from, limit: raised ? "lowest-price" : null };
    const found = enough(channel, floor);
    if (found === null) {
      if (channel !== "chase-sets") throw new RangeError("No price is enough.");
      return { priceMinor: from, limit: "never-above-reference" };
    }
    const lower = found === floor && floor > 1 ? enough(channel, 1) : null;
    return { priceMinor: found, limit: lower !== null && lower < floor ? floorLimit : null };
  };
  const told = (channel: EarningsChannel): ChannelEarnings => {
    const { priceMinor, limit } = priced(channel);
    return {
      ...(channel === "chase-sets"
        ? chaseSetsEarnings(priceMinor, terms[0], rest)
        : earnings(priceMinor, on(channel, priceMinor), on(channel, priceMinor, 0))),
      limit,
    };
  };
  return { "chase-sets": told("chase-sets"), tcgplayer: told("tcgplayer"), ebay: told("ebay") };
}

/** What a unit with these terms leaves at a Chase Sets price. */
export function chaseSetsEarnings(
  priceMinor: number,
  terms: ChaseSetsTerms,
  restOfOrderMinor: number,
): Omit<ChannelEarnings, "limit"> {
  return earnings(
    priceMinor,
    saleOnChaseSets(priceMinor, restOfOrderMinor, terms),
    saleOnChaseSets(priceMinor, 0, terms),
  );
}

function earnings(priceMinor: number, { fees, postage, keeps }: Sale, alone: Sale): Omit<ChannelEarnings, "limit"> {
  return {
    priceMinor,
    feesMinor: nearest(fees),
    postageMinor: nearest(postage),
    keepsMinor: nearest(keeps),
    aloneMinor: nearest(alone.buyerPays),
  };
}

/** Ordering's postage and Order Protection in force. */
export type OrderSaleTerms = Readonly<{
  orderProtectionBps: number;
  letterMinor: number;
  parcelMinor: number;
  parcelIncludedOunces: number;
  parcelExtraOunceMinor: number;
  postagePolicy: PostagePolicy;
}>;

/** How Chase Sets would ship this card, from its measure and the postage rates in force. */
export function chaseSetsPostage(
  measure: ProductMeasureSnapshot,
  rates: Omit<OrderSaleTerms, "orderProtectionBps">,
): Pick<ChaseSetsTerms, "letterMinor" | "letterUpToMinor" | "parcelMinor"> {
  const packed = (itemSubtotalAmount: string) =>
    buildPackagePlan({
      shippingOption: "standard",
      itemSubtotalAmount,
      postagePolicy: rates.postagePolicy,
      lines: [{ productId: measure.productId, quantity: 1, measure }],
    }).packages[0]!;
  const ounces = packed("1000.00").billableWeightOunces;
  return {
    letterMinor: packed("0.01").mailpieceClass === "letter" ? rates.letterMinor : null,
    letterUpToMinor: Math.round(rates.postagePolicy.maxLetterDeclaredValueAmount * 100),
    parcelMinor: rates.parcelMinor + Math.max(0, ounces - rates.parcelIncludedOunces) * rates.parcelExtraOunceMinor,
  };
}

function saleOnChaseSets(price: number, rest: number, terms: ChaseSetsTerms): Sale {
  const uncapped = percentUp(price, terms.salesFeeBps) + terms.salesFeeFixedMinor;
  const salesFee = terms.salesFeeCapMinor === null ? uncapped : Math.min(uncapped, terms.salesFeeCapMinor);
  // As Ordering does for a whole order: the allowance pays for Order Protection first, and what is left lowers the
  // buyer's postage. What it doesn't cover of either, the buyer pays; only the postage part comes to the seller.
  const order = price + rest;
  const allowance = Number((BigInt(order) * BigInt(terms.shippingAllowanceBps)) / WHOLE);
  const protection = percentUp(order, terms.orderProtectionBps);
  const paidProtection = Math.min(protection, allowance);
  const buyerPostage = Math.max(0, chaseSetsPostageOf(order, terms) - (allowance - paidProtection));
  const postage = shareOf(points(buyerPostage), price, rest);
  const fees = points(salesFee) + shareOf(points(paidProtection), price, rest);
  return {
    fees,
    postage,
    keeps: points(price) - fees + postage,
    buyerPays: points(price) + postage + shareOf(points(protection - paidProtection), price, rest),
  };
}

function chaseSetsPostageOf(order: number, terms: ChaseSetsTerms): number {
  return terms.letterMinor !== null && order <= terms.letterUpToMinor ? terms.letterMinor : terms.parcelMinor;
}

function saleOnChannel(price: number, rest: number, terms: ChaseSetsTerms, fees: ChannelFees): Sale {
  const orderPostage = channelPostage(price + rest, terms, fees);
  const postage = shareOf(points(orderPostage), price, rest);
  const itemTotal = withTax(points(price) + postage, fees);
  const above = fees.totalFeeAbove;
  const lowerPart = above && itemTotal > points(above.aboveMinor) ? itemTotal - points(above.aboveMinor) : 0n;
  const itemFees = fees.itemFees.reduce((sum, { bps, capMinor }) => {
    const fee = BigInt(price) * BigInt(bps);
    return sum + (capMinor !== null && fee > points(capMinor) ? points(capMinor) : fee);
  }, 0n);
  const taken =
    itemFees +
    ((itemTotal - lowerPart) * BigInt(fees.totalFeeBps) + lowerPart * BigInt(above?.bps ?? 0)) / WHOLE +
    shareOf(points(orderFee(price + rest, terms, fees)), price, rest);
  return { fees: taken, postage, keeps: points(price) - taken + postage, buyerPays: points(price) + postage };
}

function channelPostage(order: number, terms: ChaseSetsTerms, { buyerPostage }: ChannelFees): number {
  if (buyerPostage.freeFromMinor !== null && order >= buyerPostage.freeFromMinor) return 0;
  return terms.letterMinor !== null && order <= terms.letterUpToMinor
    ? buyerPostage.letterMinor
    : buyerPostage.parcelMinor;
}

function orderFee(order: number, terms: ChaseSetsTerms, fees: ChannelFees): number {
  const above = fees.orderFeeAbove;
  return above && withTax(points(order + channelPostage(order, terms, fees)), fees) > points(above.aboveMinor)
    ? above.amountMinor
    : fees.orderFeeMinor;
}

/**
 * Chase Sets rounds to whole cents, so one cent more on the price can leave a little less. Without that rounding a
 * higher price always leaves more, and the rounding adds at most two cents, which gives the first price worth trying.
 * From there every price is tried with all the terms, since one that is enough for some can be a cent short for others.
 */
function lowestOnChaseSets(
  target: Points,
  lowest: number,
  highest: number,
  rest: number,
  lots: readonly ChaseSetsTerms[],
): number | null {
  const unrounded = (price: number, terms: ChaseSetsTerms) => {
    const order = BigInt(price + rest);
    const uncapped = BigInt(price) * BigInt(terms.salesFeeBps) + points(terms.salesFeeFixedMinor);
    const cap = terms.salesFeeCapMinor === null ? uncapped : points(terms.salesFeeCapMinor);
    const paidProtection = BigInt(Math.min(terms.orderProtectionBps, terms.shippingAllowanceBps));
    const discount = order * (BigInt(terms.shippingAllowanceBps) - paidProtection);
    const full = points(chaseSetsPostageOf(price + rest, terms));
    const postage = discount < full ? shareOf(full - discount, price, rest) : 0n;
    return points(price) - (uncapped < cap ? uncapped : cap) - BigInt(price) * paidProtection + postage;
  };
  const first = lowestWhere(lowest, highest, (price) =>
    lots.every((terms) => unrounded(price, terms) >= target - 2n * WHOLE),
  );
  if (first === null) return null;
  for (let price = first; price <= highest; price += 1)
    if (lots.every((terms) => saleOnChaseSets(price, rest, terms).keeps >= target)) return price;
  return null;
}

/**
 * Price ranges, in order, within which a higher price never leaves less. Between them free postage begins, a parcel
 * replaces the letter or the other fee per order begins.
 */
function stretches(rest: number, terms: ChaseSetsTerms, fees: ChannelFees): readonly (readonly [number, number])[] {
  const starts = [1, terms.letterUpToMinor + 1 - rest, (fees.buyerPostage.freeFromMinor ?? 0) - rest];
  const split = (from: readonly number[]) => {
    const sorted = [...new Set(from)].filter((start) => start >= 1 && start <= HIGHEST_PRICE_MINOR);
    sorted.sort((a, b) => a - b);
    return sorted.map((start, index): readonly [number, number] => [
      start,
      (sorted[index + 1] ?? HIGHEST_PRICE_MINOR + 1) - 1,
    ]);
  };
  const changes = split(starts).flatMap(([from, to]) => {
    const other = (price: number) => orderFee(price + rest, terms, fees) !== orderFee(from + rest, terms, fees);
    return lowestWhere(from, to, other) ?? [];
  });
  return split([...starts, ...changes]);
}

/** The first whole number in the range that passes, when every number after it passes too. */
function lowestWhere(from: number, to: number, passes: (value: number) => boolean): number | null {
  if (from > to || !passes(to)) return null;
  let low = from;
  let high = to;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (passes(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}

function points(minor: number): Points {
  return BigInt(minor) * WHOLE;
}

function percentUp(minor: number, bps: number): number {
  return Number((BigInt(minor) * BigInt(bps) + WHOLE - 1n) / WHOLE);
}

function shareOf(amount: Points, price: number, rest: number): Points {
  return (amount * BigInt(price)) / BigInt(price + rest);
}

function withTax(amount: Points, { buyerTaxBps }: ChannelFees): Points {
  return amount + (amount * BigInt(buyerTaxBps)) / WHOLE;
}

/** To the nearest cent, a half away from zero. */
function nearest(amount: Points): number {
  const half = amount < 0n ? -WHOLE / 2n : WHOLE / 2n;
  return Number((amount + half) / WHOLE);
}
