import { describe, expect, it } from "vitest";
import {
  sameEarningsPrices,
  type ChannelFees,
  type ChaseSetsTerms,
  type EarningsChannel,
  type SameEarningsRules,
} from "./same-earnings";

const tcgplayer: ChannelFees = {
  asOf: "2027-01-02",
  itemFees: [{ bps: 1_075, capMinor: 7_500 }],
  totalFeeBps: 250,
  totalFeeAbove: null,
  orderFeeMinor: 30,
  orderFeeAbove: null,
  buyerTaxBps: 750,
  buyerPostage: { letterMinor: 149, parcelMinor: 499, freeFromMinor: 500 },
};
const ebay: ChannelFees = {
  asOf: "2027-01-02",
  itemFees: [],
  totalFeeBps: 1_325,
  totalFeeAbove: { aboveMinor: 750_000, bps: 235 },
  orderFeeMinor: 30,
  orderFeeAbove: { aboveMinor: 1_000, amountMinor: 40 },
  buyerTaxBps: 750,
  buyerPostage: { letterMinor: 0, parcelMinor: 0, freeFromMinor: null },
};
const rules: SameEarningsRules = {
  restOfOrderMinor: 800,
  mostBelowBps: 2_500,
  lowestPriceMinor: null,
  fees: { tcgplayer, ebay },
};
const raw: ChaseSetsTerms = {
  salesFeeBps: 299,
  salesFeeFixedMinor: 0,
  salesFeeCapMinor: 2_500,
  shippingAllowanceBps: 500,
  orderProtectionBps: 100,
  letterMinor: 149,
  letterUpToMinor: 5_000,
  parcelMinor: 499,
};
const slab: ChaseSetsTerms = { ...raw, letterMinor: null };
const unlimited = { ...rules, mostBelowBps: 10_000 };

describe("the same earnings on every channel", () => {
  it.each([
    [46, 47, 37],
    [500, 510, 406],
    [3_000, 3_038, 2_673],
    [30_000, 30_294, 27_019],
  ])("prices a raw card at %i cents on TCGplayer", (priceMinor, onEbay, here) => {
    const prices = sameEarningsPrices({ channel: "tcgplayer", priceMinor }, raw, rules);
    expect([prices.tcgplayer, prices.ebay, prices["chase-sets"]].map((each) => each.priceMinor)).toEqual([
      priceMinor,
      onEbay,
      here,
    ]);
    for (const each of Object.values(prices)) {
      expect(each.limit).toBeNull();
      expect(each.keepsMinor).toBeGreaterThanOrEqual(prices.tcgplayer.keepsMinor);
      expect(Math.abs(each.priceMinor - each.feesMinor + each.postageMinor - each.keepsMinor)).toBeLessThanOrEqual(1);
    }
  });

  it("prices a graded card from eBay, and says what a buyer pays for the card alone", () => {
    const prices = sameEarningsPrices({ channel: "ebay", priceMinor: 3_699 }, slab, rules);
    expect(prices.ebay).toMatchObject({ priceMinor: 3_699, aloneMinor: 3_699 });
    expect(prices["chase-sets"].priceMinor).toBeLessThan(3_699);
    // A parcel for $4.99, less the 4% of the allowance that Order Protection leaves.
    const here = prices["chase-sets"];
    expect(here.aloneMinor).toBe(Math.round(here.priceMinor * 0.96 + 499));
  });

  it("is never above the reference, never further below it than allowed, and never below the seller's lowest price", () => {
    const at = (changed: Partial<SameEarningsRules>, terms = raw) =>
      sameEarningsPrices({ channel: "tcgplayer", priceMinor: 500 }, terms, { ...rules, ...changed });
    expect(at({ mostBelowBps: 1_000 })["chase-sets"]).toMatchObject({ priceMinor: 450, limit: "most-below" });
    expect(at({ lowestPriceMinor: 480 })["chase-sets"]).toMatchObject({ priceMinor: 480, limit: "lowest-price" });
    expect(at({ lowestPriceMinor: 600 })).toMatchObject({
      "chase-sets": { priceMinor: 500, limit: "never-above-reference" },
      tcgplayer: { priceMinor: 500, limit: null },
      ebay: { priceMinor: 600, limit: "lowest-price" },
    });
    expect(at({}, { ...raw, salesFeeBps: 3_000, salesFeeCapMinor: null })["chase-sets"]).toMatchObject({
      priceMinor: 500,
      limit: "never-above-reference",
    });
  });

  it("finds the lowest price that is enough, as trying every price does", () => {
    for (const restOfOrderMinor of [0, 300, 800, 4_900])
      for (const terms of [raw, slab, { ...raw, salesFeeFixedMinor: 20 }])
        for (const channel of ["tcgplayer", "ebay"] as const)
          for (const priceMinor of [1, 2, 19, 46, 99, 250, 499, 500, 750, 931, 1_200, 4_199, 4_700, 5_100]) {
            const tried = { ...unlimited, restOfOrderMinor };
            const found = sameEarningsPrices({ channel, priceMinor }, terms, tried);
            for (const other of (["chase-sets", "tcgplayer", "ebay"] as const).filter((each) => each !== channel)) {
              const { priceMinor: price, limit } = found[other];
              const label = `${channel} ${priceMinor} to ${other}, ${restOfOrderMinor} beside it`;
              if (limit === "never-above-reference") continue;
              expect(keeps(other, price, terms, tried), label).toBeGreaterThanOrEqual(
                keeps(channel, priceMinor, terms, tried) - 1e-3,
              );
              for (let lower = 1; lower < price; lower += 1)
                if (keeps(other, lower, terms, tried) > keeps(channel, priceMinor, terms, tried) + 1e-3)
                  throw new Error(`${label}: ${lower} is enough, but ${price} was chosen`);
            }
          }
  });

  it("stays exact for the highest prices", () => {
    const { tcgplayer: there, ebay: other } = sameEarningsPrices(
      { channel: "tcgplayer", priceMinor: 50_000_000 },
      slab,
      rules,
    );
    expect(there.keepsMinor).toBe(50_000_000 - 7_500 - 1_343_750 - 30);
    expect(other.keepsMinor).toBeGreaterThanOrEqual(there.keepsMinor);
  });
});

/** The same sale worked out apart, with ordinary fractions of a cent. */
function keeps(
  channel: EarningsChannel,
  price: number,
  terms: ChaseSetsTerms,
  { restOfOrderMinor, fees }: SameEarningsRules,
) {
  const order = price + restOfOrderMinor;
  const share = price / order;
  const letter = terms.letterMinor !== null && order <= terms.letterUpToMinor;
  if (channel === "chase-sets") {
    const fee = Math.min(
      Math.ceil((price * terms.salesFeeBps) / 1e4) + terms.salesFeeFixedMinor,
      terms.salesFeeCapMinor ?? Infinity,
    );
    const full = letter ? terms.letterMinor! : terms.parcelMinor;
    return price - fee - Math.ceil(price / 100) + share * Math.max(0, full - order * 0.04);
  }
  const { itemFees, totalFeeBps, totalFeeAbove, orderFeeMinor, orderFeeAbove, buyerTaxBps, buyerPostage } =
    fees[channel];
  const free = buyerPostage.freeFromMinor !== null && order >= buyerPostage.freeFromMinor;
  const postage = free ? 0 : letter ? buyerPostage.letterMinor : buyerPostage.parcelMinor;
  const taxed = 1 + buyerTaxBps / 1e4;
  const total = (price + share * postage) * taxed;
  const lower = Math.max(0, total - (totalFeeAbove?.aboveMinor ?? Infinity));
  const fixed =
    orderFeeAbove && (order + postage) * taxed > orderFeeAbove.aboveMinor ? orderFeeAbove.amountMinor : orderFeeMinor;
  const items = itemFees.reduce(
    (sum, { bps, capMinor }) => sum + Math.min((price * bps) / 1e4, capMinor ?? Infinity),
    0,
  );
  return (
    price +
    share * postage -
    items -
    ((total - lower) * totalFeeBps + lower * (totalFeeAbove?.bps ?? 0)) / 1e4 -
    share * fixed
  );
}
