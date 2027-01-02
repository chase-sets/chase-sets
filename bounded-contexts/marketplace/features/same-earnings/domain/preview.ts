import { moneyToCents, tryMoneyToCents } from "@chase-sets/primitives/money";
import type { ProductMeasureSnapshot } from "@chase-sets/product-measures";
import { currentMarketplaceListingFeeLock, type MarketplaceListingFeeLock } from "../../listings/domain/fee-lock";
import type { EarningsRequest } from "./rules";
import {
  chaseSetsPostage,
  earningsChannels,
  sameEarningsPrices,
  type ChannelEarnings,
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
  units: number;
  priceAmount: string;
  currencyCode: string | null;
  feeLocks: readonly MarketplaceListingFeeLock[];
  measure: ProductMeasureSnapshot | null;
}>;

/** Why a Listing gets no prices. Nothing is guessed for it. */
export type NoEarningsReason = "currency" | "price" | "fee-terms" | "measure";

export type PreviewRow = Readonly<{
  listingId: string;
  title: string | null;
  summary: string | null;
  units: number;
  reference: ReferenceChannel;
  referencePriceMinor: number | null;
  reason: NoEarningsReason | null;
  channels: Readonly<Record<EarningsChannel, ChannelEarnings>> | null;
}>;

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

export function previewListing(listing: PricedListing, terms: OrderSaleTerms, request: EarningsRequest): PreviewRow {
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
  const without = (reason: NoEarningsReason): PreviewRow => ({ ...row, reason, channels: null });
  if (listing.currencyCode !== "USD") return without("currency");
  if (row.referencePriceMinor === null) return without("price");
  if (listing.feeLocks.length === 0) return without("fee-terms");
  if (measure === null) return without("measure");
  const { terms: locked } = currentMarketplaceListingFeeLock(listing.feeLocks);
  const channels = sameEarningsPrices(
    { channel, priceMinor: row.referencePriceMinor },
    {
      salesFeeBps: locked.marketplaceSalesFeePercentageBps,
      salesFeeFixedMinor: Number(moneyToCents(locked.marketplaceSalesFeeFixedAmount)),
      salesFeeCapMinor:
        locked.marketplaceSalesFeeCapAmount === null ? null : Number(moneyToCents(locked.marketplaceSalesFeeCapAmount)),
      shippingAllowanceBps: locked.shippingAllowancePercentageBps,
      orderProtectionBps: terms.orderProtectionBps,
      ...chaseSetsPostage(measure, terms),
    },
    request.rules,
  );
  return { ...row, reason: null, channels };
}

export function totalPreview(rows: readonly PreviewRow[]): PreviewTotals {
  const priced = rows.filter((row) => row.channels !== null);
  const unpriced = (reason: NoEarningsReason) => rows.filter((row) => row.reason === reason).length;
  const totalOf = (channel: EarningsChannel) => {
    const sum = (pick: (earnings: ChannelEarnings) => number) =>
      priced.reduce((total, row) => total + pick(row.channels![channel]) * row.units, 0);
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
      "fee-terms": unpriced("fee-terms"),
      measure: unpriced("measure"),
    },
    channels: Object.fromEntries(
      earningsChannels.map((channel) => [channel, totalOf(channel)]),
    ) as PreviewTotals["channels"],
  };
}
