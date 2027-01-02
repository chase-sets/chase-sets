import { z } from "zod";
import { HIGHEST_REFERENCE_MINOR, type ChannelFees, type SameEarningsRules } from "./same-earnings";

const bps = (most: number) => z.number().int().min(0).max(most);
const minor = (most: number) => z.number().int().min(0).max(most);
const PRICE = 100_000_000;

const channelFeesSchema = z
  .strictObject({
    asOf: z.iso.date(),
    itemFees: z
      .array(z.strictObject({ bps: bps(5_000), capMinor: minor(PRICE).nullable() }))
      .max(4)
      .readonly(),
    totalFeeBps: bps(5_000),
    totalFeeAbove: z.strictObject({ aboveMinor: minor(PRICE), bps: bps(5_000) }).nullable(),
    orderFeeMinor: minor(10_000),
    orderFeeAbove: z.strictObject({ aboveMinor: minor(PRICE), amountMinor: minor(10_000) }).nullable(),
    buyerTaxBps: bps(2_000),
    buyerPostage: z.strictObject({
      letterMinor: minor(10_000),
      parcelMinor: minor(10_000),
      freeFromMinor: z.number().int().min(1).max(PRICE).nullable(),
    }),
  })
  // With more than this a higher price could leave less, and no price would be enough.
  .refine(
    (fees) =>
      fees.itemFees.reduce((sum, fee) => sum + fee.bps, 0) + Math.max(fees.totalFeeBps, fees.totalFeeAbove?.bps ?? 0) <=
      5_000,
  );

const referenceSchema = z.enum(["tcgplayer", "ebay"]);

export const earningsRequestSchema = z.strictObject({
  /** The channel whose price stays, for cards without and with a grade. */
  reference: z.strictObject({ raw: referenceSchema, graded: referenceSchema }),
  rules: z.strictObject({
    restOfOrderMinor: minor(PRICE),
    mostBelowBps: bps(9_900),
    lowestPriceMinor: z.number().int().min(1).max(HIGHEST_REFERENCE_MINOR).nullable(),
    fees: z.strictObject({ tcgplayer: channelFeesSchema, ebay: channelFeesSchema }),
  }),
});
export type EarningsRequest = Readonly<z.infer<typeof earningsRequestSchema>>;

/** The day both channels' published fee pages were read. */
const READ_ON = "2027-01-02";
/** An assumption: a channel's fees count the buyer's sales tax, which the seller can't know beforehand. */
const ASSUMED_BUYER_TAX_BPS = 750;

const tcgplayer: ChannelFees = {
  asOf: READ_ON,
  itemFees: [{ bps: 1_075, capMinor: 7_500 }],
  totalFeeBps: 250,
  totalFeeAbove: null,
  orderFeeMinor: 30,
  orderFeeAbove: null,
  buyerTaxBps: ASSUMED_BUYER_TAX_BPS,
  buyerPostage: { letterMinor: 149, parcelMinor: 499, freeFromMinor: 500 },
};

const ebay: ChannelFees = {
  asOf: READ_ON,
  itemFees: [],
  totalFeeBps: 1_325,
  totalFeeAbove: { aboveMinor: 750_000, bps: 235 },
  orderFeeMinor: 30,
  orderFeeAbove: { aboveMinor: 1_000, amountMinor: 40 },
  buyerTaxBps: ASSUMED_BUYER_TAX_BPS,
  buyerPostage: { letterMinor: 0, parcelMinor: 0, freeFromMinor: null },
};

/**
 * Published fees per selling plan, in the United States for trading cards. A plan whose fees nobody has read has none:
 * the seller enters them.
 */
export const publishedFees: Readonly<Record<string, Readonly<Record<string, ChannelFees | null>>>> = {
  tcgplayer: {
    standard: tcgplayer,
    pro: {
      ...tcgplayer,
      itemFees: [
        { bps: 925, capMinor: 7_500 },
        { bps: 250, capMinor: 7_500 },
      ],
    },
  },
  ebay: { "no-store": ebay, store: null },
};

export const defaultEarningsRequest: EarningsRequest = {
  reference: { raw: "tcgplayer", graded: "ebay" },
  rules: {
    // Measured in real orders, until a seller's own orders can say.
    restOfOrderMinor: 800,
    mostBelowBps: 2_500,
    lowestPriceMinor: null,
    fees: { tcgplayer, ebay },
  } satisfies SameEarningsRules,
};
