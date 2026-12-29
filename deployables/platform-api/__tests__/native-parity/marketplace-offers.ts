import { createHash, randomBytes } from "node:crypto";
import type { EventRecordToStore } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { accounts, id, insert } from "./callers";
import { contextOf } from "./marketplace-histories";
import {
  address,
  card,
  cards,
  item,
  listing,
  listings,
  ownWords,
  photoId,
  product,
  raw,
  words,
  type Row,
} from "./marketplace-words";
import { ago, day, hour } from "./times";

/** Offers, by what is special about each. The stranger makes them, unless their name says who does. */
export const offers = {
  whole: 1,
  graded: 2,
  euro: 3,
  dollar: 4,
  more: 5,
  /** What no listing of the owner's is of, and the owner has. */
  stocked: 6,
  nameless: 7,
  paused: 8,
  withdrawn: 9,
  accepted: 10,
  withoutCurrency: 11,
  withoutVersion: 12,
  declined: 13,
  ofNothing: 14,
  dear: 15,
  odd: 16,
  ofOwner: 20,
  ofOwnerAccepted: 21,
  ofRecovery: 22,
  ofPlatform: 23,
  /** What a policy of its buyer says of each. */
  unread: 30,
  ofPaused: 31,
  outdated: 32,
  unselected: 33,
  held: 34,
  applied: 35,
  stale: 36,
  heldFromTheStart: 37,
  asAllowed: 38,
  boundUnseen: 39,
  onlyShown: 40,
  long: 41,
  unknown: 999,
} as const;
export const offer = (n: number) => id("off", n);
/** More offers than are told at once. */
export const offerCrowd = Array.from({ length: 53 }, (_, n) => 100 + n);

/** The policies of the stranger, by what became of each, and those of others. */
export const policies = {
  active: 1,
  outdated: 2,
  paused: 3,
  stopped: 4,
  draft: 5,
  shown: 6,
  long: 7,
  /** The read model does not have it yet. */
  unlisted: 8,
  ofOwner: 9,
  /** The read model has it, and it has no event. */
  pageAlone: 10,
  unknown: 999,
} as const;
export const buyerPolicy = (n: number) => id("bop", n);

const page = (n: number, change: Row = {}): Row => ({
  offer_id: offer(n),
  buyer_account_id: accounts.stranger,
  catalog_catalog_item_id: card(cards.whole),
  product_id: product(cards.whole),
  item_title: `Offer ${n}`,
  selected_options: raw,
  shipping_destination_snapshot: address,
  price_amount: "20",
  price_currency_code: "USD",
  last_stream_version: 1,
  quantity_requested: 1,
  created_at: ago((n + 1) * day),
  updated_at: ago(n * hour),
  ...change,
});
const sold: Row = {
  status: "accepted",
  accepted_seller_account_id: accounts.owner,
  accepted_listing_id: listing(listings.full),
  accepted_inventory_item_id: item(listings.full),
  listing_evidence_policy_hash: "sha256:policy",
  listing_evidence_snapshot_hash: "sha256:snapshot",
  accepted_at: ago(hour),
};
const managed = [
  offers.unread,
  offers.ofPaused,
  offers.outdated,
  offers.unselected,
  offers.held,
  offers.applied,
  offers.stale,
  offers.heldFromTheStart,
  offers.asAllowed,
  offers.boundUnseen,
  offers.onlyShown,
  offers.long,
] as const;
const pageRows: readonly Row[] = [
  page(offers.whole, {
    item_title: words,
    item_subtitle: "Base Set",
    product_summary: "Form: Raw",
    selected_options: [...raw, { dimensionId: "dim_other", note: ownWords }, { ...raw[0], note: ownWords }],
    last_stream_version: 7,
  }),
  page(offers.graded, { catalog_catalog_item_id: card(cards.slab), product_id: product(cards.slab) }),
  page(offers.euro, { product_id: product(cards.mixed), price_currency_code: "EUR", price_amount: "3.5" }),
  page(offers.dollar, { product_id: product(cards.mixed), price_amount: "8" }),
  page(offers.more, { product_id: product(cards.mixed), price_amount: "8", quantity_requested: 5 }),
  page(offers.stocked, { product_id: product(cards.plain), quantity_requested: 3 }),
  page(offers.nameless, { product_id: "none", quantity_requested: 9 }),
  page(offers.paused, { status: "paused" }),
  page(offers.withdrawn, { status: "withdrawn" }),
  page(offers.accepted, sold),
  page(offers.withoutCurrency, { price_currency_code: null }),
  page(offers.withoutVersion, { last_stream_version: 0 }),
  page(offers.declined),
  page(offers.ofNothing, { product_id: product(cards.unknown) }),
  page(offers.dear, { price_amount: "99999.99" }),
  // Of another kind than any command stores.
  page(offers.odd, { selected_options: "{}", shipping_destination_snapshot: "null", item_title: "" }),
  page(offers.ofOwner, { buyer_account_id: accounts.owner }),
  page(offers.ofOwnerAccepted, {
    buyer_account_id: accounts.owner,
    ...sold,
    accepted_seller_account_id: accounts.stranger,
  }),
  page(offers.ofRecovery, { buyer_account_id: accounts.recovery, price_amount: "0.25" }),
  page(offers.ofPlatform, { buyer_account_id: accounts.platform }),
  ...managed.map((n) => page(n, { product_id: product(cards.mixed), price_amount: "15", last_stream_version: 2 })),
  ...offerCrowd.map((n) =>
    page(n, {
      buyer_account_id: accounts.recovery,
      product_id: product(cards.popular),
      price_amount: String((n % 3) + 1),
      quantity_requested: (n % 5) + 1,
      // Three at a time.
      created_at: ago((n - (n % 3)) * day),
      updated_at: ago((n - (n % 3)) * hour),
    }),
  ),
];

const selection = (n: number): Row => ({
  offerId: offer(n),
  offerVersion: 1,
  catalogItemId: card(cards.whole),
  productId: product(cards.whole),
  selectedOptions: raw,
  quantity: 1,
  maximumUnitItemAmount: "20.00",
});
const terms = (selected: readonly number[], change: Row = {}): Row => ({
  currency: "USD",
  adjustmentBps: -250,
  offers: selected.map(selection),
  ...change,
});
const audit = (n: number, buyer: string, operation: number): Row => ({
  schemaVersion: 1,
  policyId: buyerPolicy(n),
  buyerAccountId: buyer,
  actorUserId: id("usr", 3),
  operationId: `op-${n}-${operation}`,
  requestHash: "a".repeat(64),
  recordedAt: "2026-12-01T00:00:00.000Z",
});
export type Told = readonly [kind: string, change?: Row];
const shown = (selected: readonly number[], change: Row = {}, more: Row = {}): Told => [
  "previewed",
  { previewId: "b".repeat(64), policyVersion: 2, terms: terms(selected, change), ...more },
];
const allowed = (selected: readonly number[], more: Row = {}): Told => [
  "authorized",
  {
    previewId: "b".repeat(64),
    policyVersion: 2,
    terms: terms(selected),
    revision: 1,
    consentedAt: "2026-12-01T00:00:00.000Z",
    ...more,
  },
];
const market = (freshUntil: string): Row => ({ marketPrice: { freshUntil, amount: "15.00" }, note: words });
const outcomes: readonly Row[] = [
  {
    offerId: offer(offers.heldFromTheStart),
    currentUnitItemAmount: "15.00",
    result: { status: "held", reason: "no-price", evidence: {} },
  },
  {
    offerId: offer(offers.asAllowed),
    currentUnitItemAmount: "15.00",
    result: { status: "target", unitItemAmount: "15.00", evidence: market(ago(-day)) },
  },
];
const { heldFromTheStart, asAllowed, held, applied, stale } = offers;
const selected = [held, applied, stale, heldFromTheStart, asAllowed, offers.ofOwner, offers.unknown] as const;

const policyHistories: Readonly<Record<number, readonly Told[]>> = {
  [policies.active]: [["created"], shown(selected, {}, { outcomes }), allowed(selected, { outcomes })],
  [policies.outdated]: [
    ["created"],
    shown([offers.outdated]),
    allowed([offers.outdated]),
    // As it was before a policy had no allowance, and before it had an adjustment.
    shown([offers.outdated, offers.onlyShown], { itemCommitmentAllowance: "100.00", adjustmentBps: undefined }),
  ],
  [policies.paused]: [
    ["created"],
    shown([offers.ofPaused]),
    allowed([offers.ofPaused]),
    [
      "commitment-consumed",
      {
        offerId: offer(offers.ofPaused),
        offerVersion: 1,
        revision: 1,
        currency: "USD",
        unitItemAmount: "1.00",
        quantity: 1,
        itemAmount: "1.00",
        consumedItemAmount: "1.00",
        evaluationEvidence: {},
      },
    ],
    ["paused"],
  ],
  [policies.stopped]: [["created"], shown([offers.whole]), ["stopped"]],
  [policies.draft]: [["created"]],
  [policies.shown]: [["created"], shown([offers.whole, offers.long], { currency: "EUR" })],
  // More than one page of events.
  [policies.long]: [["created"], ...Array.from({ length: 500 }, () => shown([offers.onlyShown]))],
  [policies.unlisted]: [["created"], shown([offers.boundUnseen])],
  [policies.ofOwner]: [["created"], shown([offers.ofOwner])],
};

const submission = (n: number, buyer: string): Row => ({
  offerId: offer(n),
  buyerAccountId: buyer,
  priceAmount: "15.00",
  priceCurrencyCode: "USD",
  catalogItemId: card(cards.whole),
  productId: product(cards.whole),
  itemTitle: words,
  itemSubtitle: null,
  selectedOptions: raw,
  productSummary: null,
  quantityRequested: 1,
  shippingDestinationSnapshot: address,
});
const evidence = [
  {
    assetRevision: "rev-1",
    assets: [
      {
        byteSize: 1_000,
        density: null,
        height: 560,
        mediaType: "image/webp",
        publicUrl: "https://old.example.test/1.webp",
        role: "gallery",
        storageKey: "marketplace/1.webp",
        width: 400,
      },
    ],
    capturedAt: null,
    photoId: photoId(1),
    slotId: "front",
    sortOrder: 0,
    sourceHash: words,
    uploadedAt: "2026-11-01T00:00:00.000Z",
    viewKind: null,
  },
] as const;
/** Each member is written in the order the hash is of. */
const snapshotHash = createHash("sha256")
  .update(JSON.stringify({ evidence, policyHash: null, schemaVersion: 1 }))
  .digest("hex");
const acceptance = (n: number, buyer: string): Row => ({
  ...submission(n, buyer),
  sellerAccountId: accounts.owner,
  listingId: listing(listings.full),
  inventoryItemId: item(listings.full),
  listingVersion: 3,
  acceptedAt: "2026-12-02T00:00:00+01:00",
  marketplaceSalesFeeUnitAmount: "1.50",
  sellerNetUnitAmount: "13.50",
  shippingAllowancePercentageBps: 500,
  listingEvidenceSnapshot: {
    schemaVersion: 1,
    policyHash: null,
    snapshotHash: `sha256:${snapshotHash}`,
    createdAt: "2026-12-02T00:00:00.000Z",
    evidence,
  },
});
const lifecycle = (n: number, buyer: string): Row => ({
  offerId: offer(n),
  buyerAccountId: buyer,
  at: "2026-12-01T00:00:00.000Z",
});
const bound = (n: number, buyer: string, policy: number): Told => [
  "buyer-policy-bound",
  { offerId: offer(n), buyerAccountId: buyer, policyId: buyerPolicy(policy) },
];
const evaluated = (n: number, status: "applied" | "held"): Told => [
  "managed-evaluated",
  {
    offerId: offer(n),
    policyId: buyerPolicy(policies.active),
    policyVersion: 3,
    operationId: `op-${n}`,
    status,
    reason: status === "held" ? "no-price" : "market-price-target",
    evidence: market(ago(-day)),
  },
];
const { stranger, owner } = accounts;
const made = (n: number, ...rest: readonly Told[]): readonly Told[] => [
  ["submitted", submission(n, stranger)],
  ...rest,
];
const offerHistories: Readonly<Record<number, readonly Told[]>> = {
  [offers.whole]: made(offers.whole, [
    "price-updated",
    { offerId: offer(offers.whole), buyerAccountId: stranger, priceAmount: "20.00" },
  ]),
  [offers.accepted]: made(offers.accepted, ["accepted", acceptance(offers.accepted, stranger)]),
  [offers.withdrawn]: made(offers.withdrawn, ["withdrawn", lifecycle(offers.withdrawn, stranger)]),
  [offers.ofOwner]: [["submitted", submission(offers.ofOwner, owner)], bound(offers.ofOwner, owner, policies.ofOwner)],
  [offers.ofPaused]: made(offers.ofPaused, bound(offers.ofPaused, stranger, policies.paused)),
  [offers.outdated]: made(offers.outdated, bound(offers.outdated, stranger, policies.outdated)),
  [held]: made(held, bound(held, stranger, policies.active), evaluated(held, "held")),
  [applied]: made(applied, bound(applied, stranger, policies.active), evaluated(applied, "applied")),
  [heldFromTheStart]: made(heldFromTheStart, bound(heldFromTheStart, stranger, policies.active)),
  [asAllowed]: made(asAllowed, bound(asAllowed, stranger, policies.active)),
  [offers.boundUnseen]: made(offers.boundUnseen, bound(offers.boundUnseen, stranger, policies.unlisted)),
  [offers.onlyShown]: made(offers.onlyShown),
  [offers.long]: made(
    offers.long,
    ...Array.from({ length: 500 }, (_, n): Told => [n % 2 ? "resumed" : "paused", lifecycle(offers.long, stranger)]),
  ),
};

const buyerOf = (policy: number) => (policy === policies.ofOwner ? owner : stranger);
/** A policy as the read model has it, by its events. */
function policyPage(n: number): Row {
  let state: Row = { policyId: buyerPolicy(n), buyerAccountId: buyerOf(n), status: "draft", revision: 0 };
  const history = policyHistories[n]!;
  for (const [kind, change] of history)
    if (kind === "previewed") state = { ...state, preview: change };
    else if (kind === "authorized")
      state = { ...state, status: "active", revision: 1, authority: change!.terms, preview: null };
    else if (kind === "paused" || kind === "stopped") state = { ...state, status: kind, preview: null };
  return {
    policy_id: buyerPolicy(n),
    buyer_account_id: buyerOf(n),
    state,
    // One is behind its events.
    last_stream_version: history.length - (n === policies.outdated ? 1 : 0),
  };
}
const listed = [
  policies.active,
  policies.outdated,
  policies.paused,
  policies.stopped,
  policies.draft,
  policies.shown,
  policies.long,
  policies.ofOwner,
] as const;
const member = (n: number, policy: number, buyer: string = stranger): Row => ({
  offer_id: offer(n),
  policy_id: buyerPolicy(policy),
  buyer_account_id: buyer,
});
const judged = (n: number, status: string, freshUntil: string, change: Row = {}): Row => ({
  offer_id: offer(n),
  policy_id: buyerPolicy(policies.active),
  status,
  reason: status === "held" ? "no-price" : "market-price-target",
  evidence: { policyRevision: 1, ...market(freshUntil) },
  last_stream_version: 2,
  ...change,
});

/** What the stranger can pay with, by why it may not be offered. */
const instrument = (n: number, change: Row = {}): Row => ({
  account_id: stranger,
  instrument_id: `pm_${n}`,
  category: "card",
  readiness: "ready",
  checkout_eligible: true,
  display_label: `Card ${n}`,
  ...change,
});
const instruments: readonly Row[] = [
  instrument(1, { display_label: words }),
  instrument(2, { category: "bank-account", display_label: "" }),
  instrument(3, { readiness: "pending" }),
  instrument(4, { checkout_eligible: false }),
  instrument(5, { removed_at: ago(day) }),
  instrument(6, { removed_at: ago(-day) }),
  instrument(7, { category: "wallet" }),
  { ...instrument(8), account_id: owner },
];
const consent = "offer-automatic-charge-v1";
const standing = (account: string, change: Row): Row => ({
  account_id: account,
  state: "active",
  generation: 1,
  use_balance: false,
  stream_version: 2,
  ...change,
});
const standings: readonly Row[] = [
  standing(stranger, {
    generation: 3,
    use_balance: true,
    instrument_id: "pm_1",
    instrument_category: "card",
    consent_version: consent,
    latest_held_order_id: id("ord", 1),
  }),
  standing(accounts.recovery, { use_balance: true, state: "held", consent_version: "offer-automatic-charge-v12" }),
  standing(accounts.platform, { state: "revoked" }),
];

/** The stream that says which consent text is in force. */
export const consentStream = "platform-policy.consent-activation-authority-marketplace.offer-payment-consent";
const policyKey = "marketplace.offer-payment-consent";
const at = "2026-12-01T00:00:00.000Z";
const actorUserId = id("usr", 9);
export const activated = (version: string): Told => [
  "activated",
  { policyKey, activation: { version, documentId: "doc-1", activatedAt: at, actorUserId } },
];
export const deactivated = (version: string): Told => [
  "deactivated",
  { policyKey, deactivation: { deactivatedVersion: version, deactivatedAt: at, actorUserId } },
];
const consentHistory: readonly Told[] = [
  [
    "registered",
    { policyKey, registration: { contextName: "marketplace", schemaSummary: "parity", registeredAt: at } },
  ],
  activated(consent),
];
/** Says more of the consent text, after so many events. */
export const tellConsent = (db: PgTransactionalPool, after: number, history: readonly Told[]) =>
  append(
    createPostgresEventStore({ pool: db }),
    consentStream,
    "platform-policy.consent-activation-authority",
    accounts.platform,
    history,
    { after },
  );

const agent = (...scopes: readonly string[]) => ({
  scopes,
  secret: `ucp_at_${randomBytes(24).toString("base64url")}`,
});
/** Agents of the owner, by what they were let do. */
export const agents = {
  offers: agent("offers:read"),
  listings: agent("listings:read"),
  both: agent("offers:read", "listings:read"),
} as const;

export async function seedAgents(identity: PgTransactionalPool) {
  for (const [index, { scopes, secret }] of Object.values(agents).entries())
    await insert(identity, "identity_linked_platform_authorizations", {
      authorization_id: id("upa", 50 + index),
      platform_profile_url: "https://agent.example.test/profile",
      client_id: "parity-agent",
      user_id: id("usr", 1),
      account_id: owner,
      scopes,
      status: "active",
      access_token_hash: createHash("sha256").update(secret).digest("hex"),
      access_token_expires_at: ago(-hour),
      granted_at: ago(day),
    });
  return Object.values(agents).map(({ secret }) => secret);
}

type Store = ReturnType<typeof createPostgresEventStore>;
async function append(
  store: Store,
  streamId: string,
  prefix: string,
  account: string,
  history: readonly Told[],
  { audit = () => ({}), after = 0 }: Readonly<{ audit?: (index: number) => Row; after?: number }> = {},
) {
  const events = history.map(([kind, change], index) => ({
    eventType: `${prefix}.${kind}`,
    payload: { ...audit(index), ...change },
  })) as unknown as EventRecordToStore[];
  for (let first = 0; first < events.length; first += 100)
    await store.appendToStream({
      streamId,
      expectedVersion: after + first === 0 ? "no_stream" : after + first,
      context: contextOf(account, id("usr", 3)),
      events: events.slice(first, first + 100),
    } as Parameters<typeof store.appendToStream>[0]);
}

export async function seedOffers(db: PgTransactionalPool) {
  const tables: readonly (readonly [string, readonly Row[]])[] = [
    ["marketplace_offer_pages", pageRows],
    [
      "marketplace_offer_seller_declines",
      [
        {
          seller_account_id: owner,
          buyer_account_id: stranger,
          listing_id: listing(listings.full),
          product_id: product(cards.whole),
          offer_id: offer(offers.declined),
          offer_price_amount: "20",
          listing_price_amount: "25",
          declined_at: ago(day),
        },
      ],
    ],
    [
      "marketplace_buyer_offer_policy_pages",
      [
        ...listed.map(policyPage),
        {
          policy_id: buyerPolicy(policies.pageAlone),
          buyer_account_id: accounts.recovery,
          state: { policyId: buyerPolicy(policies.pageAlone) },
          last_stream_version: 1,
        },
      ],
    ],
    [
      "marketplace_buyer_offer_policy_memberships",
      [
        member(offers.unread, policies.unknown),
        member(offers.ofPaused, policies.paused),
        member(offers.outdated, policies.outdated),
        member(offers.unselected, policies.active),
        ...[held, applied, stale, heldFromTheStart, asAllowed].map((n) => member(n, policies.active)),
        member(offers.ofOwner, policies.ofOwner, owner),
      ],
    ],
    [
      "marketplace_managed_offer_audit",
      [
        judged(held, "held", ago(-day)),
        judged(applied, "applied", ago(-day)),
        judged(stale, "applied", ago(day)),
        // Of what was allowed before.
        judged(asAllowed, "held", ago(-day), { evidence: { policyRevision: 0 } }),
      ],
    ],
    [
      "marketplace_buyer_payment_instrument_snapshots",
      [stranger, owner].map((account_id) => ({ account_id, published_at: ago(day), last_stream_version: 1 })),
    ],
    ["marketplace_buyer_payment_instruments", instruments],
    ["marketplace_offer_payment_authorizations", standings],
  ];
  for (const [table, rows] of tables) for (const row of rows) await insert(db, table, row);

  const store = createPostgresEventStore({ pool: db });
  for (const [n, history] of Object.entries(offerHistories))
    await append(store, `marketplace.offer-${offer(Number(n))}`, "marketplace.offer", stranger, history);
  for (const [n, history] of Object.entries(policyHistories)) {
    const policy = Number(n);
    const stream = `marketplace.offer-policy-${buyerPolicy(policy)}`;
    await append(store, stream, "marketplace.offer-policy", buyerOf(policy), history, {
      audit: (index) => audit(policy, buyerOf(policy), index),
    });
  }
  await tellConsent(db, 0, consentHistory);
}
