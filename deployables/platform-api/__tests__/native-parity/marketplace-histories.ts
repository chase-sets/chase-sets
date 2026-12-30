import type { EventId } from "@chase-sets/primitives/typed-ids";
import type { EventRecordToStore, EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { accounts, id } from "./callers";
import {
  address,
  card,
  cards,
  item,
  listing,
  listings,
  locks,
  oldPhoto,
  photo,
  photoId,
  product,
  raw,
  words,
  type Row,
} from "./marketplace-words";
import { ago, day } from "./times";

export const contextOf = (account: string, user = id("usr", 1)) =>
  ({
    tenantId: "tnt_identity",
    audit: { performedByUserId: user, forAccountId: account },
  }) as unknown as EventStoreContext;

/** An event of a listing, by the last part of its name. */
export type Told = readonly [kind: string, payload: Row, by?: Readonly<{ eventId: string; metadata: Row }>];

const terms = {
  marketplaceSalesFeeUnitAmount: "2.50",
  sellerNetUnitAmount: "22.50",
  shippingAllowancePercentageBps: 500,
  termsScheduleId: "sch_parity",
  termsAgreementId: null,
  termsResolvedAt: "2026-11-01T00:00:00.000Z",
  feeQuoteFingerprint: "quote-1",
};
export const created = (n: number, change: Row = {}): Told => [
  "created",
  {
    listingId: listing(n),
    accountId: accounts.owner,
    inventoryItemId: item(n),
    catalogItemId: card(cards.whole),
    productId: product(cards.whole),
    itemLanguageCode: "de",
    itemTitle: words,
    itemSubtitle: null,
    selectedOptions: raw,
    productSummary: "Raw",
    gradedCard: null,
    storageLocationName: "Main",
    shipFromCode: "SF-1",
    shipFromAddress: address,
    priceAmount: "25.00",
    priceCurrencyCode: "USD",
    ...terms,
    feeLocks: locks,
    quantityCap: 5,
    purchaseLimits: { maxUnitsPerOrder: null, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null },
    evidenceRequirements: null,
    evidence: [],
    ...change,
  },
];
export const published = (n: number): Told => [
  "published",
  { listingId: listing(n), sellerAccountId: accounts.owner, publishedAt: "2026-11-02T00:00:00.000Z" },
];
const paused: Told = ["paused", { reason: "seller" }];

export const channel = (n: number) => ({ kind: "channel-connection", connectionId: `chc_${n}` }) as const;
export const native = { kind: "native-marketplace" } as const;
const price = (n: number, revision: number, amount: string): Row => ({
  accountId: accounts.owner,
  listingId: listing(listings.onChannel),
  target: channel(n),
  targetPriceRevision: revision,
  priceAmount: amount,
  priceCurrencyCode: "USD",
  connectionAuthority: { connectionId: `chc_${n}`, note: words },
  acceptedByUserId: id("usr", 1),
  acceptedAt: "2026-11-03T00:00:00.000Z",
  sourceEventId: id("evt", revision),
  decision: { kind: "seller-reference" },
});
const accepted = (n: number, revision: number, amount: string): Told => [
  "target-price-accepted",
  { schemaVersion: 1, acceptedTargetPrice: price(n, revision, amount) },
];

/** One that takes more than one page of its events to read. */
export const manyChanges = 501;
const histories: Readonly<Record<number, readonly Told[]>> = {
  [listings.full]: [
    created(listings.full, {
      evidence: [photo(1, 1), oldPhoto(1, 2), photo(1, 3, { slotId: "back", viewKind: "back" })],
    }),
    ["photos-added", { evidence: [photo(1, 1), oldPhoto(1, 2), photo(1, 3), photo(1, 4)] }],
    [
      "photo-classified",
      { photoId: photoId(2), slotId: "back", viewKind: "back", altText: null, capturedAt: ago(90 * day) },
    ],
    [
      "photo-replaced",
      { replacedPhotoId: photoId(3), photo: photo(1, 5, { replacesPhotoId: photoId(3), slotId: "corner" }) },
    ],
    ["photos-reordered", { orderedPhotoIds: [photoId(5), photoId(2), photoId(1), photoId(4)] }],
    ["photo-removed", { photoId: photoId(4) }],
    published(listings.full),
    [
      "price-updated",
      { priceAmount: "24.00", priceCurrencyCode: "USD", ...terms, feeQuoteFingerprint: " ", feeLocks: locks },
    ],
    [
      "quantity-cap-updated",
      {
        quantityCap: 5,
        followsStock: true,
        purchaseLimits: { maxUnitsPerOrder: 1, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: 2 },
        ...terms,
        termsAgreementId: "agr_1",
        feeLocks: locks,
      },
    ],
    // As it was recorded before a listing had a currency and a share of the postage.
    ["price-updated", { priceAmount: "25.00", marketplaceSalesFeeUnitAmount: "2.50", feeLocks: [] }],
    ["offer-commitment-recorded", { offerId: id("off", 1), note: words }],
  ],
  [listings.cheap]: [
    created(listings.cheap, {
      evidence: [photo(2, 1), photo(2, 2, { slotId: "back", viewKind: "back" })],
      priceAmount: "9.50",
    }),
    published(2),
  ],
  [listings.draft]: [
    created(listings.draft, {
      priceAmount: "3.00",
      catalogItemId: card(cards.plain),
      productId: product(cards.plain),
      selectedOptions: [],
    }),
  ],
  [listings.paused]: [
    created(listings.paused),
    published(listings.paused),
    [
      "auto-unlisted",
      { reportId: id("rpt", 1), reportCount: 3, threshold: 3, autoUnlistedAt: "2026-11-04T00:00:00.000Z" },
    ],
    published(listings.paused),
    [
      "operator-unlisted",
      {
        listingEnforcement: {
          version: 1,
          listingEnforcementActionId: id("lea", 1),
          accountId: accounts.owner,
          source: "operator-unlist",
          sourceActionId: id("rca", 1),
          occurredAt: "2026-11-05T00:00:00.000Z",
        },
      },
    ],
  ],
  [listings.withdrawn]: [
    // The same picture twice.
    created(listings.withdrawn, {
      evidence: [photo(5, 1), photo(5, 2, { assetSet: photo(5, 1).assetSet, slotId: "back", viewKind: "back" })],
    }),
    ["withdrawn", {}],
  ],
  [listings.unstocked]: Array.from(
    { length: manyChanges },
    (_, n): Told => (n === 0 ? created(listings.unstocked) : n % 2 ? published(listings.unstocked) : paused),
  ),
  [listings.graded]: [
    created(listings.graded, {
      catalogItemId: card(cards.slab),
      productId: product(cards.slab),
      gradedCard: { gradingCompany: "PSA", grade: "10", certificationNumber: null, note: words },
      evidence: [photo(9, 1, { slotId: "label", viewKind: "label" })],
    }),
    ["certification-number-set", { certificationNumber: "12345678" }],
    ["evidence-requirements-refreshed", { evidenceRequirements: null }],
  ],
  [listings.odd]: [created(listings.odd, { selectedOptions: [], evidence: null })],
  [listings.onChannel]: [
    // It was never offered on Marketplace, so it has no price there.
    created(listings.onChannel, {
      priceAmount: null,
      priceCurrencyCode: null,
      ...Object.fromEntries(Object.keys(terms).map((name) => [name, null])),
      feeLocks: [],
    }),
    accepted(1, 1, "11.00"),
    accepted(2, 1, "12.00"),
    accepted(1, 2, "13.00"),
    ["channel-activated", { schemaVersion: 1, connectionId: "chc_1", targetPriceRevision: 2, allocationRevision: 7 }],
  ],
  [listings.eventsAlone]: [
    created(listings.eventsAlone),
    [
      "purchase-limits-updated",
      { purchaseLimits: { maxUnitsPerOrder: 1, maxUnitsPerDay: 2, maxUnitsPerCustomerAccount: 3 } },
    ],
  ],
  [listings.ofStranger]: [created(listings.ofStranger, { accountId: accounts.stranger })],
  [listings.usedUp]: [
    created(listings.usedUp, { accountId: accounts.recovery, inventoryItemId: item(listings.ofAway) }),
    published(listings.usedUp),
    ["paused", { reason: "quantity-sold", reasonBeforeSold: "policy-input-missing" }],
    ["paused", { reason: "quantity-sold", reasonBeforeSold: "seller" }],
    // The latest pause counts, and not the latest event.
    [
      "purchase-limits-updated",
      { purchaseLimits: { maxUnitsPerOrder: 1, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null } },
    ],
  ],
};

const stored = (events: readonly Told[]): EventRecordToStore[] =>
  events.map(([kind, payload, by]) => ({
    eventType: `marketplace.listing.${kind}`,
    payload,
    ...(by && { eventId: by.eventId as EventId, metadata: by.metadata }),
  })) as unknown as EventRecordToStore[];

export async function appendListing(pool: PgTransactionalPool, n: number, events: readonly Told[], account: string) {
  const store = createPostgresEventStore({ pool });
  for (let first = 0; first < events.length; first += 100)
    await store.appendToStream({
      streamId: `marketplace.listing-${listing(n)}`,
      expectedVersion: first === 0 ? "no_stream" : first,
      context: contextOf(account),
      events: stored(events.slice(first, first + 100)),
    } as Parameters<typeof store.appendToStream>[0]);
}

const others: Readonly<Record<number, string>> = {
  [listings.ofStranger]: accounts.stranger,
  [listings.usedUp]: accounts.recovery,
};

export async function seedHistories(pool: PgTransactionalPool) {
  for (const [n, events] of Object.entries(histories))
    await appendListing(pool, Number(n), events, others[Number(n)] ?? accounts.owner);
}
