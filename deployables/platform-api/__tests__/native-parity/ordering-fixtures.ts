import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

const words = "Glurak: “Rúnir” 🐉 <b>&amp;</b> \\ \"\t'";
/** What only the two sides of an order may see. No log holds it. */
const ownWords = "parity-own-words";

/** The account the guest token stands for, and two that sell. */
export const guest = id("acc", 90);
const unnamed = id("acc", 101);
const unknown = id("acc", 999);

/** How many events each context has that Ordering follows, before the ones that belong together. */
export const noted = {
  catalog: 5,
  marketplace: 7,
  checkout: 1,
  identity: 1,
  inventory: 2,
  fulfillment: 3,
  payments: 2,
  settlement: 1,
  "platform-operations": 2,
  ordering: 4,
} as const;
/** What accepting an offer stored in each of the two contexts, right after those. */
export const told = {
  accepted: "marketplace.offer.accepted",
  withdrawn: "marketplace.offer.withdrawn",
  created: "ordering.order.created",
  claimed: "ordering.order.parity-noted",
} as const;

const options = [
  { dimensionId: "dim_condition", optionId: "opt_near_mint" },
  { dimensionId: "dim_finish", optionId: "opt_foil" },
];
/** Numbers as PostgreSQL keeps them, which is not how a server writes them. */
const numbers = '{"whole":1.0,"small":1e-7,"large":1e21,"exact":12345678901234567890,"minus":-0.0}';

const order = (n: number, change: Row = {}) => ({
  order_id: id("ord", n),
  display_reference: `CS-${n}`,
  source_type: "cart-checkout",
  source_reference_id: id("cks", n),
  buyer_account_id: accounts.owner,
  seller_account_id: accounts.stranger,
  shipping_option: "standard",
  item_subtotal_amount: "12.5",
  shipping_base_amount: "4.99",
  shipping_discount_amount: "0",
  shipping_allowance_amount: "0.63",
  shipping_overage_amount: "4.36",
  protection_amount: "0.20",
  protection_allowance_amount: "0.10",
  protection_overage_amount: "0.10",
  shipping_charge_amount: "4.36",
  sales_tax_amount: "1.01",
  taxable_amount: "12.50",
  tax_jurisdiction_state: "CO",
  tax_rate_bps: 810,
  tax_quoted_at: ago(30 * day),
  total_amount: "17.97",
  marketplace_sales_fee_amount: "1.25",
  seller_net_amount: "11.25",
  seller_item_net_amount: "11.25",
  seller_payout_amount: "10.52",
  terms_resolved_at: ago(30 * day),
  shipping_destination_snapshot: { name: ownWords, line1: "1 Main St", countryCode: "US" },
  shipping_origin_snapshot: { name: ownWords, line1: "2 Side St" },
  status: "pending-payment",
  // Two at a time are of the same microsecond.
  created_at: ago((20 + Math.floor(n / 2)) * day),
  updated_at: ago(day + Math.floor(n / 2) * hour),
  ...change,
});

/** Purchases of the owner, by what is special about each. */
export const purchases = {
  unpaid: 201,
  paying: 202,
  failed: 203,
  waiting: 204,
  packing: 205,
  packed: 206,
  unshipped: 207,
  stopped: 208,
  cancelled: 209,
  draft: 210,
  refunded: 211,
  refundedOnly: 212,
  pictured: 213,
  unnamed: 214,
  unknown: 215,
  own: 216,
  odd: 217,
  bare: 218,
} as const;
/** How the bank dispute of each stands, by all that was reported of it. */
export const disputed = [
  [purchases.paying, "open", ["lost", "open", "won"]],
  [purchases.waiting, "inquiry", ["inquiry", "won"]],
  [purchases.packed, "lost", ["inquiry", "lost", "won"]],
  [purchases.cancelled, "won", ["won", "won"]],
  [purchases.unpaid, null, []],
] as const;
const dispute = (n: number, state: string, of: number): Row => ({
  order_id: id("ord", n),
  provider_dispute_id: `dp_${of}`,
  payment_id: id("pay", n),
  state,
  opened_at: ago((10 + of) * hour),
  reported_at: ago((5 + of) * hour),
  ended_at: state === "won" || state === "lost" ? ago((5 + of) * hour) : null,
});
const ready = { status: "ready-for-fulfillment", ready_for_fulfillment_at: ago(day) };
const special: readonly Row[] = [
  order(purchases.unpaid, {
    pending_payment_at: ago(day),
    payment_deadline_at: ago(hour),
    payment_deadline_policy: "card-30m",
  }),
  order(purchases.paying, { payment_deadline_at: ago(hour), payment_deadline_policy: "card-30m" }),
  order(purchases.failed, { status: "pending-reservation" }),
  order(purchases.waiting, ready),
  order(purchases.packing, ready),
  order(purchases.packed, ready),
  order(purchases.unshipped, ready),
  order(purchases.stopped, ready),
  order(purchases.cancelled, { status: "cancelled", cancelled_at: ago(hour), cancellation_reason: words }),
  order(purchases.draft, { status: "draft", display_reference: "" }),
  order(purchases.refunded, ready),
  order(purchases.refundedOnly, ready),
  order(purchases.pictured, ready),
  order(purchases.unnamed, { seller_account_id: unnamed, tax_jurisdiction_state: null }),
  order(purchases.unknown, { seller_account_id: unknown, source_reference_id: null }),
  order(purchases.own, { seller_account_id: accounts.owner }),
  order(purchases.odd, {
    total_amount: "9999999999.99",
    item_subtotal_amount: "-5",
    shipping_destination_snapshot: numbers,
    shipping_origin_snapshot: "[]",
    tax_provider_name: words,
    tax_provider_quote_reference: words,
    terms_schedule_id: "terms_1",
    terms_agreement_id: "agreement_1",
    // A time before 1970, whose milliseconds are rounded down.
    created_at: "1969-12-31T23:59:59.999900Z",
  }),
  order(purchases.bare),
];
/** Orders with an offer behind them, or a review ahead of them, are the stranger's purchases. */
export const guestOrder = 301;

const line = (of: number, n: number, change: Row = {}) => ({
  order_id: id("ord", of),
  line_id: id("oln", of * 100 + n),
  line_index: n,
  listing_id: id("lst", of),
  inventory_item_id: id("inv", of),
  catalog_catalog_item_id: id("cit", n),
  product_id: `product_${n}`,
  card_variant: n === 0 ? "Reverse Foil" : null,
  item_title: "Charizard",
  item_subtitle: "Base Set",
  selected_options: options,
  product_summary: "Near Mint, Foil",
  unit_price_amount: "6.25",
  quantity: 2,
  line_total_amount: "12.5",
  marketplace_sales_fee_unit_amount: "0.63",
  marketplace_sales_fee_total_amount: "1.25",
  seller_net_unit_amount: "5.62",
  seller_net_total_amount: "11.25",
  ...change,
});

const picture = (role: string, file: string, change: Row = {}) => ({
  role,
  storageKey: `marketplace/listings/${file}`,
  publicUrl: "https://old.example.test/picture.webp",
  sha256: "ab".repeat(32),
  width: 10,
  height: 20,
  density: null,
  byteSize: 5,
  ...change,
});
/** What an order keeps of a listing's photos, which its buyer is only shown the pictures of. */
export const photographed = (listing: string) => {
  const photo = (photoId: string, sortOrder: number, change: Row = {}) => ({
    photoId,
    slotId: "front",
    viewKind: null,
    sortOrder,
    assets: [
      picture("source", `${listing}/${photoId}/source-1.webp`),
      picture("thumbnail", `${listing}/${photoId}/thumbnail-1-a.webp`),
      picture("catalog-detail", `${listing}/${photoId}/catalog-detail-2x-1.webp`, { density: 2 }),
      // One of another listing, one of no known kind, and one laid out as they were once.
      picture("thumbnail", `${id("lst", 9_999)}/${photoId}/thumbnail-1.webp`),
      picture("poster", `${listing}/${photoId}/poster-1.webp`),
      picture("search-card", `${accounts.stranger}/${listing}/${photoId}/search-card-1.webp`),
    ],
    originalFileName: ownWords,
    sourceHash: "cd".repeat(32),
    ...change,
  });
  return {
    schemaVersion: 1,
    evidence: [
      photo(id("pho", 3), 1),
      photo(id("pho", 2), 1, { slotId: null }),
      photo(id("pho", 1), 0),
      photo(id("pho", 4), 0.5, { assets: [] }),
      { photoId: id("pho", 5), sortOrder: 7, assets: photo(id("pho", 5), 7).assets },
    ],
  };
};

const lines: readonly Row[] = [
  ...Object.values(purchases)
    .filter((of) => of !== purchases.bare)
    .map((of) => line(of, 1)),
  // The order of its lines is not that of their ids.
  line(purchases.odd, 3, { line_index: 0, item_title: words, item_subtitle: null, product_summary: null }),
  line(purchases.odd, 4, {
    line_index: 0,
    selected_options: { odd: true },
    quantity: 2_147_483,
    unit_price_amount: "0",
  }),
  line(purchases.odd, 5, {
    selected_options: "null",
    marketplace_sales_fee_percentage_bps: 1_000,
    marketplace_sales_fee_fixed_amount: "0.3",
    marketplace_sales_fee_cap_amount: "50",
  }),
  line(purchases.pictured, 2, { listing_evidence_snapshot: photographed(id("lst", purchases.pictured)) }),
  line(purchases.pictured, 3, { listing_evidence_snapshot: { evidence: [] } }),
  ...Array.from({ length: 20 }, (_, n) => line(n + 1, 1, { quantity: n + 1 })),
  ...Array.from({ length: 5 }, (_, n) => line(101 + n, 1)),
  line(guestOrder, 1, { listing_evidence_snapshot: photographed(id("lst", guestOrder)) }),
];

const hold = (n: number, of: number, change: Row = {}) => ({
  hold_id: id("hld", n),
  order_id: id("ord", of),
  seller_account_id: accounts.owner,
  inventory_item_id: id("inv", of),
  quantity: n,
  status: "active",
  created_at: ago(day),
  ...change,
});
const deadline = (of: number, change: Row = {}) => ({
  order_id: id("ord", of),
  payment_id: id("pay", of),
  payment_method_category: "card",
  payment_deadline_at: ago(-day),
  payment_deadline_policy: "bank-3d",
  updated_at: ago(hour),
  ...change,
});
const shipment = (of: number, change: Row = {}) => ({
  order_id: id("ord", of),
  shipment_id: id("shp", of),
  shipment_status: "awaiting-package",
  package_status: "awaiting-package",
  created_at: ago(day),
  updated_at: ago(hour),
  ...change,
});
const refund = (n: number, of: number, change: Row = {}) => ({
  refund_id: id("rfd", n),
  order_id: id("ord", of),
  payment_id: id("pay", of),
  amount: "3.5",
  currency_code: "USD",
  status: "issued",
  requested_at: ago(2 * hour),
  issued_at: ago(hour),
  ...change,
});
const supportCase = (n: number, of: number, change: Row = {}) => ({
  support_request_id: id("sup", n),
  order_id: id("ord", of),
  buyer_account_id: accounts.owner,
  seller_account_id: accounts.stranger,
  flow_type: "item-not-received",
  status: "open",
  active_hold: true,
  opened_at: ago(3 * hour),
  ...change,
});
const parcel = (n: number, of: number, status: string, delivered: string | null) => ({
  shipment_id: id("shp", 1_000 + n),
  order_id: id("ord", of),
  status,
  created_at: ago(2 * day),
  updated_at: ago(day),
  delivered_at: delivered,
});

/** Offers the owner made that were accepted, by what became of each. */
export const offers = {
  single: 1,
  inBatch: 2,
  alsoInBatch: 3,
  ordersTwice: 4,
  unordered: 5,
  ofAnotherListing: 6,
  ofAnotherBuyer: 7,
  fromACart: 8,
} as const;
const batch = "batch-1";
const offer = (n: number, change: Row = {}) => ({
  offer_id: id("ofr", n),
  buyer_account_id: accounts.owner,
  seller_account_id: accounts.stranger,
  listing_id: id("lst", 400 + n),
  inventory_item_id: id("inv", 400 + n),
  listing_version: 1,
  catalog_catalog_item_id: id("cit", 1),
  product_id: "product_1",
  item_title: "Charizard",
  price_amount: "5.00",
  price_currency_code: "USD",
  marketplace_sales_fee_unit_amount: "0.50",
  seller_net_unit_amount: "4.50",
  terms_resolved_at: ago(day),
  fee_quote_fingerprint: "parity",
  listing_evidence_policy_hash: "parity",
  listing_evidence_snapshot: { evidence: [] },
  quantity_requested: 1,
  accepted_at: ago(day),
  updated_at: ago(day),
  ...change,
});
/** They are bought by the owner's account only as offers, so the lists count them too. */
const ofOffer = (n: number, change: Row = {}) =>
  order(400 + n, { source_type: "offer-acceptance", source_reference_id: id("ofr", n), ...change });
const offerOrders: readonly Row[] = [
  ofOffer(offers.single),
  ofOffer(offers.inBatch, { source_reference_id: batch }),
  ofOffer(offers.ordersTwice),
  ofOffer(9, { source_reference_id: id("ofr", offers.ordersTwice) }),
  ofOffer(offers.ofAnotherListing),
  ofOffer(offers.ofAnotherBuyer, { buyer_account_id: accounts.recovery }),
  ofOffer(offers.fromACart, { source_type: "cart-checkout" }),
];
const offerLines: readonly Row[] = [
  line(400 + offers.single, 1),
  line(400 + offers.inBatch, 1),
  line(400 + offers.inBatch, 2, { listing_id: id("lst", 400 + offers.alsoInBatch), product_id: "product_1" }),
  line(400 + offers.ordersTwice, 1),
  line(409, 1, { listing_id: id("lst", 400 + offers.ordersTwice) }),
  line(400 + offers.ofAnotherListing, 1, { listing_id: id("lst", 1) }),
  line(400 + offers.ofAnotherBuyer, 1),
  line(400 + offers.fromACart, 1),
];

/** Orders of the stranger from the owner, by what may be said of a review of each. */
export const reviews = {
  open: 501,
  over: 502,
  ended: 503,
  held: 504,
  written: 505,
  revealed: 506,
  none: 507,
  invalid: 508,
  malformed: 509,
  ofOthers: 510,
  behind: 511,
  unknownSource: 512,
  ahead: 513,
  untold: 514,
} as const;
/** How many the owner bought and sold: more than one page of either. All but one of the offers are the owner's. */
export const bought = 60 + special.length + offerOrders.length - 1;
export const sold = 55 + 1 + Object.keys(reviews).length;
/** Where Marketplace is when the projection of these is there. */
export const reviewedAt = 20;
const slot = (authorRole: string, change: Row = {}) => ({
  authorRole,
  eligibleAt: "2026-11-01T00:00:00.000Z",
  effectiveDeadlineAt: "2099-01-01T00:00:00.000Z",
  submissionState: "allowed",
  held: false,
  activeReviewId: null,
  activeReviewRevealedAt: null,
  ...change,
});
const written = { activeReviewId: id("rev", 1) };
const opportunity = (of: number, change: Row = {}, row: Row = {}) => ({
  order_id: id("ord", of),
  generation: 3,
  source_position: 9,
  valid: true,
  fact: {
    factSchemaVersion: 1,
    orderId: id("ord", of),
    buyerAccountId: accounts.stranger,
    sellerAccountId: accounts.owner,
    generation: "3",
    sourceGeneration: "source-3",
    provenance: { ordering: "10", fulfillment: "9", support: "0", marketplace: "7" },
    generatedAt: "2026-12-01T00:00:00.000Z",
    buyerToSeller: slot("buyer"),
    sellerToBuyer: slot("seller"),
    ...change,
  },
  ...row,
});
/** The same state on both sides of the order. */
const both = (of: number, change: Row) =>
  opportunity(of, { buyerToSeller: slot("buyer", change), sellerToBuyer: slot("seller", change) });
const opportunities: readonly Row[] = [
  opportunity(reviews.open),
  both(reviews.over, { effectiveDeadlineAt: "2026-12-02T00:00:00.000Z" }),
  both(reviews.ended, { submissionState: "expired" }),
  both(reviews.held, { ...written, held: true, activeReviewRevealedAt: "2026-12-01T00:00:00.000Z" }),
  both(reviews.written, { ...written, effectiveDeadlineAt: "2026-12-02T00:00:00.000Z" }),
  both(reviews.revealed, { ...written, activeReviewRevealedAt: "2026-12-01T00:00:00.000Z" }),
  opportunity(reviews.none, { buyerToSeller: null, sellerToBuyer: null }),
  opportunity(reviews.invalid, {}, { valid: false }),
  opportunity(reviews.malformed, { more: 1 }),
  opportunity(reviews.ofOthers, { buyerAccountId: accounts.recovery }),
  opportunity(reviews.behind),
  opportunity(reviews.unknownSource),
  opportunity(reviews.ahead, {}, { source_position: reviewedAt + 1 }),
];
const opportunitySources: readonly (readonly [of: number, source: string, position: number])[] = [
  [reviews.open, "ordering", 10],
  [reviews.open, "fulfillment", 9],
  [reviews.open, "platform-operations", 0],
  [reviews.open, "marketplace", 7],
  [reviews.behind, "ordering", 11],
  [reviews.unknownSource, "pricing", 1],
];

/** Policies by the days they were in force. */
export const policies = { now: 1, before: 2, next: 3, draft: 4, retired: 5, odd: 6, forever: 7 } as const;
export const policy = (n: number) => id("pol", n);
const payload = {
  policyVersion: "postage-1",
  maxLetterUnits: 8,
  maxLetterWeightOunces: 3.5,
  maxLetterThicknessInches: 0.25,
  maxLetterDeclaredValueAmount: 50,
  letterEnvelopeWeightOunces: 0.4,
  parcelPackagingWeightOunces: 2,
  parcelRequiredShippingOptions: ["expedited", "priority"],
  letterRequiredPhysicalFlags: ["bendable"],
  parcelRequiredPhysicalFlags: ["rigid", "metal"],
  signatureRequiredShippingOptions: [],
  signatureRequiredDeclaredValueAmount: 250,
  signatureRequiredPhysicalFlags: [],
  insuranceRequiredDeclaredValueAmount: null,
};
const postage = (n: number, status: string, from: number, until: number | null, change: Row = {}) => ({
  policy_id: policy(n),
  label: `Policy ${n}`,
  status,
  policy_version: `postage-${n}`,
  payload: { ...payload, policyVersion: `postage-${n}` },
  effective_from: ago(from * day),
  effective_until: until === null ? null : ago(until * day),
  created_by_user_id: id("usr", 9),
  created_at: ago(400 * day),
  updated_at: ago(n * hour),
  activated_at: status === "active" ? ago(from * day) : null,
  ...change,
});
const postageRows: readonly Row[] = [
  postage(policies.now, "active", 10, -10, { activation_reason: words }),
  postage(policies.before, "active", 100, 10),
  postage(policies.next, "active", -10, -20),
  postage(policies.draft, "draft", 5, null, {
    payload: { ...payload, maxLetterUnits: 4, signatureRequiredPhysicalFlags: ["metal", null, "jumbo"] },
  }),
  postage(policies.retired, "retired", 200, 100, { retired_at: ago(100 * day), label: words }),
  postage(policies.odd, "draft", 6, null, {
    payload:
      '{"maxLetterUnits":8.0,"maxLetterWeightOunces":1e21,"maxLetterThicknessInches":1e-7,"maxLetterDeclaredValueAmount":"50","letterEnvelopeWeightOunces":true,"parcelPackagingWeightOunces":-0.0,"parcelRequiredShippingOptions":{},"letterRequiredPhysicalFlags":[["a","b"],1.50,null],"more":12345678901234567890}',
  }),
  // Ended long ago, and activated by nobody knows whom.
  postage(policies.forever, "active", 2_000, 1_000, { activated_at: null }),
];
const histories: readonly (readonly [of: number, event: string, before: number])[] = [
  [policies.now, "created", 20],
  [policies.now, "revised", 15],
  [policies.now, "activated", 10],
  // Of the same time as the one before.
  [policies.now, "noted", 10],
  [policies.draft, "created", 5],
];

export async function seedOrdering(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    await seedTables(api.pools.ordering);
    for (const source of Object.keys(noted) as (keyof typeof noted)[])
      await noteEvents(api.pools[source], source, noted[source]);
    await append(api.pools.marketplace, `marketplace.offer-${id("ofr", 1)}`, [told.accepted]);
    await append(api.pools.marketplace, `marketplace.offer-${id("ofr", 2)}`, [told.withdrawn]);
    await append(api.pools.ordering, `ordering.order-${id("ord", 401)}`, [told.created, told.claimed]);
    return { callers, secrets: [...tokens, ownWords, "Rúnir"] };
  } finally {
    await api.close();
  }
}

const append = (pool: PgTransactionalPool, streamId: string, types: readonly string[]) =>
  createPostgresEventStore({ pool }).appendToStream({
    streamId,
    expectedVersion: "no_stream",
    context: {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
    } as unknown as EventStoreContext,
    events: types.map((eventType) => ({ eventType, payload: {} })),
  });

async function seedTables(db: PgTransactionalPool) {
  for (const [table, rows] of [
    [
      "ordering_account_pages",
      [
        { account_id: accounts.owner, display_name: words },
        { account_id: accounts.stranger, display_name: "Shop stranger" },
        { account_id: unnamed, display_name: null },
      ],
    ],
    [
      "ordering_order_pages",
      [
        ...Array.from({ length: 60 }, (_, n) => order(n + 1, n % 3 === 0 ? ready : {})),
        ...Array.from({ length: 55 }, (_, n) =>
          order(101 + n, {
            buyer_account_id: accounts.recovery,
            seller_account_id: accounts.owner,
            status: n % 2 === 0 ? "pending-reservation" : "draft",
          }),
        ),
        ...special,
        order(guestOrder, { buyer_account_id: guest, ...ready }),
        ...offerOrders,
        ...Object.values(reviews).map((of) =>
          order(of, {
            buyer_account_id: accounts.stranger,
            seller_account_id: id("acc", 1),
            // They are older than what the lists of the owner begin with.
            updated_at: ago((100 + of) * day),
          }),
        ),
      ],
    ],
    ["ordering_order_line_pages", [...lines, ...offerLines]],
    [
      "ordering_order_hold_pages",
      [
        hold(1, 101),
        hold(3, 101),
        hold(2, 101, { created_at: ago(2 * day), status: "released", released_at: ago(hour) }),
        hold(4, purchases.own),
      ],
    ],
    [
      "ordering_payment_deadline_inputs",
      [
        deadline(purchases.unpaid, { payment_id: null }),
        deadline(purchases.paying),
        deadline(purchases.failed, { terminal_failure_at: ago(hour), failure_code: "declined" }),
        deadline(purchases.waiting),
      ],
    ],
    [
      "ordering_fulfillment_cancellation_inputs",
      [
        shipment(purchases.waiting),
        shipment(purchases.packing, { shipment_status: "packing", packing_started_at: ago(hour) }),
        shipment(purchases.packed, { package_prepared_at: ago(hour) }),
        shipment(purchases.stopped, { cancelled_at: ago(hour) }),
        shipment(purchases.unpaid),
      ],
    ],
    [
      "ordering_order_refund_timeline_pages",
      [
        refund(2, purchases.refunded),
        refund(1, purchases.refunded),
        refund(3, purchases.refunded, {
          requested_at: ago(3 * hour),
          issued_at: null,
          failed_at: ago(hour),
          amount: null,
        }),
        refund(4, purchases.refundedOnly, { currency_code: "CAD", status: "requested", issued_at: null }),
        refund(5, purchases.own),
      ],
    ],
    [
      "ordering_order_refund_totals",
      [{ order_id: id("ord", purchases.refunded), refunded_amount: "7", currency_code: "usd", refunded_at: ago(hour) }],
    ],
    [
      "ordering_order_support_money_pages",
      [
        supportCase(2, purchases.refunded),
        supportCase(1, purchases.refunded),
        supportCase(3, purchases.refunded, {
          opened_at: ago(4 * hour),
          status: "resolved",
          resolution_type: "refund",
          refund_amount: "7",
          resolved_at: ago(hour),
          released_at: ago(hour),
          active_hold: false,
        }),
        supportCase(4, purchases.own),
        supportCase(5, purchases.own, { released_at: ago(2 * hour) }),
      ],
    ],
    [
      "ordering_order_payment_disputes",
      disputed.flatMap(([n, , states]) => states.map((state, of) => dispute(n, state, of))),
    ],
    [
      "ordering_order_hold_reconciliations",
      [
        { support_request_id: id("sup", 5), reconciled_at: ago(minute) },
        { support_request_id: id("sup", 99), reconciled_at: ago(minute) },
      ],
    ],
    [
      "ordering_order_review_shipment_sources",
      [
        parcel(1, purchases.refunded, "delivered", ago(3 * hour)),
        parcel(2, purchases.refunded, "delivered", ago(2 * hour)),
        parcel(3, purchases.refunded, "in-transit", null),
        parcel(4, purchases.waiting, "in-transit", null),
      ],
    ],
    [
      "ordering_offer_acceptance_inputs",
      [
        offer(offers.single),
        offer(offers.inBatch, { acceptance_batch_id: batch }),
        offer(offers.alsoInBatch, { acceptance_batch_id: batch }),
        offer(offers.ordersTwice),
        offer(offers.unordered),
        offer(offers.ofAnotherListing),
        offer(offers.ofAnotherBuyer, { buyer_account_id: accounts.recovery }),
        offer(offers.fromACart),
      ],
    ],
    [
      "ordering_seller_open_order_claims",
      [
        [1, accounts.owner, "claimed"],
        [2, accounts.owner, "claimed"],
        [3, accounts.owner, "released"],
        [4, accounts.stranger, "claimed"],
      ].map(([n, seller, status]) => ({ order_id: id("ord", n as number), seller_account_id: seller, status })),
    ],
    ["ordering_order_review_opportunity_pages", opportunities],
    [
      "ordering_order_review_opportunity_sources",
      opportunitySources.map(([of, source, position]) => ({
        order_id: id("ord", of),
        source_context_name: source,
        source_position: position,
      })),
    ],
    ["ordering_postage_policy_pages", postageRows],
    [
      "ordering_postage_policy_history",
      histories.map(([of, event, before]) => ({
        policy_id: policy(of),
        event_type: `ordering.postage-policy.${event}`,
        actor_user_id: id("usr", 9),
        reason: event === "revised" ? words : null,
        status: "active",
        policy_version: `postage-${of}`,
        payload,
        effective_from: ago(10 * day),
        recorded_at: ago(before * day),
      })),
    ],
  ] as const satisfies readonly (readonly [string, readonly Row[]])[])
    for (const row of rows) await insert(db, table, row);
}
