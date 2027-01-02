import { moneyToCents, tryMoneyToCents } from "@chase-sets/primitives/money";
import type { ProductMeasureSnapshot } from "@chase-sets/product-measures";
import type { MarketplaceListingFeeLock } from "../../listings/domain/fee-lock";
import type { EarningsRequest } from "./rules";
import {
  chaseSetsEarnings,
  chaseSetsPostage,
  earningsChannels,
  HIGHEST_REFERENCE_MINOR,
  sameEarningsPrices,
  type ChannelEarnings,
  type ChaseSetsTerms,
  type EarningsChannel,
  type OrderSaleTerms,
  type PriceLimit,
  type ReferenceChannel,
} from "./same-earnings";

/** A Listing that is for sale or can be put on sale. Its price now is the reference channel's. */
export type PricedListing = Readonly<{
  listingId: string;
  title: string | null;
  summary: string | null;
  graded: boolean;
  /** Units left to sell. */
  units: number;
  priceAmount: string;
  currencyCode: string | null;
  feeLocks: readonly MarketplaceListingFeeLock[];
  measure: ProductMeasureSnapshot | null;
}>;

/** Why a Listing gets no prices. Nothing is guessed for it. */
export type NoEarningsReason = "currency" | "price" | "too-high" | "fee-terms" | "measure";

type UnitSums = Readonly<{ priceMinor: number; feesMinor: number; keepsMinor: number; aloneMinor: number }>;

export type PreviewRow = Readonly<{
  listingId: string;
  title: string | null;
  summary: string | null;
  units: number;
  reference: ReferenceChannel;
  referencePriceMinor: number | null;
  reason: NoEarningsReason | null;
  /** For the next unit to sell. */
  channels: Readonly<Record<EarningsChannel, ChannelEarnings>> | null;
}>;

/** A row, and the amounts of all its units: units locked at other terms cost another fee. */
export type WorkedOut = Readonly<{ row: PreviewRow; all: Readonly<Record<EarningsChannel, UnitSums>> | null }>;

export type PreviewTotals = Readonly<{
  listings: number;
  units: number;
  unpriced: Readonly<Record<NoEarningsReason, number>>;
  /** Amounts for every unit of the Listings that have prices. */
  channels: Readonly<
    Record<
      EarningsChannel,
      Readonly<{
        priceMinor: number;
        feesMinor: number;
        keepsMinor: number;
        aloneMinor: number;
        /** Listings whose price a limit decided, so that it leaves more or less than the reference does. */
        limits: Readonly<Record<PriceLimit, number>>;
      }>
    >
  >;
}>;

export function previewListing(listing: PricedListing, terms: OrderSaleTerms, request: EarningsRequest): WorkedOut {
  const { listingId, title, summary, units, measure } = listing;
  const channel = request.reference[listing.graded ? "graded" : "raw"];
  const cents = tryMoneyToCents(listing.priceAmount);
  const row = {
    listingId,
    title,
    summary,
    units,
    reference: channel,
    referencePriceMinor: cents === null || cents <= 0n ? null : Number(cents),
  };
  const without = (reason: NoEarningsReason): WorkedOut => ({ row: { ...row, reason, channels: null }, all: null });
  if (listing.currencyCode !== "USD") return without("currency");
  if (row.referencePriceMinor === null) return without("price");
  if (row.referencePriceMinor > HIGHEST_REFERENCE_MINOR) return without("too-high");
  if (listing.feeLocks.length === 0) return without("fee-terms");
  if (measure === null) return without("measure");
  const postage = chaseSetsPostage(measure, terms);
  const lots = unitLots(listing).map(({ units: count, lock }) => ({
    units: count,
    terms: {
      salesFeeBps: lock.terms.marketplaceSalesFeePercentageBps,
      salesFeeFixedMinor: Number(moneyToCents(lock.terms.marketplaceSalesFeeFixedAmount)),
      salesFeeCapMinor:
        lock.terms.marketplaceSalesFeeCapAmount === null
          ? null
          : Number(moneyToCents(lock.terms.marketplaceSalesFeeCapAmount)),
      shippingAllowanceBps: lock.terms.shippingAllowancePercentageBps,
      orderProtectionBps: terms.orderProtectionBps,
      ...postage,
    } satisfies ChaseSetsTerms,
  }));
  const [next, ...later] = lots.map((lot) => lot.terms);
  if (!next) return without("fee-terms");
  const channels = sameEarningsPrices(
    { channel, priceMinor: row.referencePriceMinor },
    [next, ...later],
    request.rules,
  );
  const price = channels["chase-sets"].priceMinor;
  return {
    row: { ...row, reason: null, channels },
    all: {
      tcgplayer: sums([{ units, each: channels.tcgplayer }]),
      ebay: sums([{ units, each: channels.ebay }]),
      "chase-sets": sums(
        lots.map((lot) => ({
          units: lot.units,
          each: chaseSetsEarnings(price, lot.terms, request.rules.restOfOrderMinor),
        })),
      ),
    },
  };
}

/** The units left with the terms each sells at, as Ordering takes them: the oldest locks count, the newest of them first. */
function unitLots({ units, feeLocks }: PricedListing) {
  let left = units;
  const lots = feeLocks.flatMap((lock) => {
    const taken = Math.min(lock.unitCount, left);
    left -= taken;
    return taken > 0 ? [{ units: taken, lock }] : [];
  });
  const newest = feeLocks.at(-1);
  if (left > 0 && newest) lots.push({ units: left, lock: newest });
  return lots.reverse();
}

function sums(lots: readonly Readonly<{ units: number; each: UnitSums }>[]): UnitSums {
  const sum = (pick: (each: UnitSums) => number) => lots.reduce((total, lot) => total + pick(lot.each) * lot.units, 0);
  return {
    priceMinor: sum((each) => each.priceMinor),
    feesMinor: sum((each) => each.feesMinor),
    keepsMinor: sum((each) => each.keepsMinor),
    aloneMinor: sum((each) => each.aloneMinor),
  };
}

export function totalPreview(listings: readonly WorkedOut[]): PreviewTotals {
  const rows = listings.map(({ row }) => row);
  const priced = rows.filter((row) => row.channels !== null);
  const unpriced = (reason: NoEarningsReason) => rows.filter((row) => row.reason === reason).length;
  const totalOf = (channel: EarningsChannel) => {
    const sum = (pick: (sums: UnitSums) => number) =>
      listings.reduce((total, { all }) => total + (all === null ? 0 : pick(all[channel])), 0);
    const limited = (limit: PriceLimit) => priced.filter((row) => row.channels![channel].limit === limit).length;
    return {
      priceMinor: sum((each) => each.priceMinor),
      feesMinor: sum((each) => each.feesMinor),
      keepsMinor: sum((each) => each.keepsMinor),
      aloneMinor: sum((each) => each.aloneMinor),
      limits: {
        "never-above-reference": limited("never-above-reference"),
        "most-below": limited("most-below"),
        "lowest-price": limited("lowest-price"),
      },
    };
  };
  return {
    listings: rows.length,
    units: priced.reduce((total, row) => total + row.units, 0),
    unpriced: {
      currency: unpriced("currency"),
      price: unpriced("price"),
      "too-high": unpriced("too-high"),
      "fee-terms": unpriced("fee-terms"),
      measure: unpriced("measure"),
    },
    channels: Object.fromEntries(
      earningsChannels.map((channel) => [channel, totalOf(channel)]),
    ) as PreviewTotals["channels"],
  };
}
