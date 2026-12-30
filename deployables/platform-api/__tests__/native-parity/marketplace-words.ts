import { id } from "./callers";
import { ago, hour } from "./times";

export type Row = Readonly<Record<string, unknown>>;

/** A word no log may hold. */
export const odd = "Rúnir";
export const words = `Glurak: “${odd}” 🐉 <b>&amp;</b> \\ "\t'`;
/** What only a seller may see. No log and no answer to anyone else holds it. */
export const ownWords = "parity-own-words";

/** Cards, by what is special about each. */
export const cards = { whole: 1, plain: 2, mixed: 3, slab: 4, misshapen: 5, popular: 6, unknown: 999 } as const;
export const card = (n: number) => id("cat", n);
export const product = (n: number) => `${card(n)}::`;
export const item = (n: number) => id("inv", n);
export const listing = (n: number) => id("lst", n);
export const place = (n: number) => id("loc", n);
export const photoId = (n: number) => id("lpho", n);

export const raw = [
  { dimensionId: "dim_form", optionId: "opt_raw" },
  { dimensionId: "dim_condition", optionId: "opt_nm" },
] as const;
export const address = {
  name: ownWords,
  line1: "1 Main St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
} as const;

/** Listings, by what is special about each. The first ones have both a page and events. */
export const listings = {
  full: 1,
  cheap: 2,
  draft: 3,
  paused: 4,
  withdrawn: 5,
  unstocked: 6,
  euro: 7,
  dollar: 8,
  graded: 9,
  soldOut: 10,
  odd: 11,
  onChannel: 12,
  /** A page without an event, and events without a page. */
  pageAlone: 13,
  eventsAlone: 14,
  ofStranger: 21,
  ofAway: 31,
  usedUp: 32,
  ofUnnamed: 41,
} as const;
/** A product so many listings offer, more than are told at once. */
export const crowd = Array.from({ length: 53 }, (_, n) => 100 + n);

const variant = (role: string, storageKey: string, change: Row = {}): Row => ({
  role,
  width: 400,
  height: 560,
  density: null,
  mediaType: "image/webp",
  storageKey,
  publicUrl: `https://old.example.test/${storageKey}`,
  byteSize: 1_000,
  generatedAt: "2026-11-01T00:00:00.000Z",
  ...change,
});
/** A photo of a listing with a picture in each of the ways its key was ever written. */
export function photo(of: number, n: number, change: Row = {}): Row {
  const key = `marketplace/listings/${listing(of)}/${photoId(n)}`;
  return {
    photoId: photoId(n),
    originalFilename: `${ownWords}.jpg`,
    altText: words,
    slotId: "front",
    viewKind: "front",
    status: "active",
    sortOrder: n,
    capturedAt: ago(hour),
    uploadedAt: "2026-11-01T00:00:00.000Z",
    assetRevision: `rev-${n}`,
    replacesPhotoId: null,
    assetSet: {
      kind: "listing-photo",
      sourceHash: ` ${n}123456789abcdef0123456789 `,
      source: variant("source", `${key}/source-1.webp`, { width: 1_200, height: 1_600 }),
      variants: [
        variant("thumbnail", `${key}/thumbnail-1a.webp`, { note: ownWords }),
        variant("search-card", `${key}/search-card-1x-b.webp`, { density: 1 }),
        variant("catalog-detail", `${key}/catalog-detail-2x-c.webp`, { density: 2 }),
        // One of another listing, one of no known kind, and one laid out as they were once.
        variant("thumbnail", `marketplace/listings/${listing(9_999)}/${photoId(n)}/thumbnail-1.webp`),
        variant("poster", `${key}/poster-1.webp`),
        variant("search-card", `${id("acc", 1)}/${listing(of)}/${photoId(n)}/search-card-1.webp`),
      ],
    },
    ...change,
  };
}
/** A photo as it was stored before a photo had a place, a state or a revision. */
export function oldPhoto(of: number, n: number): Row {
  const { photoId: name, sortOrder, uploadedAt, assetSet } = photo(of, n);
  return { photoId: name, sortOrder, uploadedAt, assetSet };
}
/** A photo none of whose pictures has an address any more. */
export function unseenPhoto(of: number, n: number): Row {
  const seen = photo(of, n);
  return { ...seen, assetSet: { ...(seen.assetSet as Row), variants: [] } };
}

const lock = (unitCount: number, fingerprint: string, terms: Row = {}): Row => ({
  unitCount,
  terms: {
    marketplaceSalesFeePercentageBps: 1_000,
    marketplaceSalesFeeFixedAmount: "0.00",
    marketplaceSalesFeeCapAmount: null,
    shippingAllowancePercentageBps: 500,
    termsScheduleId: "sch_parity",
    termsAgreementId: null,
    termsResolvedAt: "2026-11-01T00:00:00.000Z",
    ...terms,
  },
  marketplaceSalesFeeUnitAmount: "2.50",
  sellerNetUnitAmount: "22.50",
  feeQuoteFingerprint: fingerprint,
});
export const locks: readonly Row[] = [lock(3, "quote-1"), lock(2, "quote-2", { termsAgreementId: "agr_1" })];
