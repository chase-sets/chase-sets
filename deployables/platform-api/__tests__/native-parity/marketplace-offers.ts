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
  unknown: 999,
} as const;
export const offer = (n: number) => id("off", n);
/** More offers than are told at once. */
export const offerCrowd = Array.from({ length: 53 }, (_, n) => 100 + n);

/** The policies of the stranger, by what became of each. */
export const policies = {
  active: 1,
  outdated: 2,
  paused: 3,
  /** The read model does not have it yet. */
  unlisted: 8,
  unknown: 999,
} as const;
export const buyerPolicy = (n: number) => id("bop", n);
const { stranger, owner } = accounts;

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
const audit = (n: number, operation: number): Row => ({
  schemaVersion: 1,
  policyId: buyerPolicy(n),
  buyerAccountId: stranger,
  actorUserId: id("usr", 3),
  operationId: `op-${n}-${operation}`,
  requestHash: "a".repeat(64),
  recordedAt: "2026-12-01T00:00:00.000Z",
});
type Told = readonly [kind: string, change?: Row];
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
const selected = [held, applied, stale, heldFromTheStart, asAllowed] as const;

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
  [policies.unlisted]: [["created"], shown([offers.boundUnseen])],
};

/** A policy as the read model has it, by its events. */
function policyPage(n: number): Row {
  let state: Row = { policyId: buyerPolicy(n), buyerAccountId: stranger, status: "draft", revision: 0 };
  const history = policyHistories[n]!;
  for (const [kind, change] of history)
    if (kind === "previewed") state = { ...state, preview: change };
    else if (kind === "authorized")
      state = { ...state, status: "active", revision: 1, authority: change!.terms, preview: null };
    else if (kind === "paused") state = { ...state, status: kind, preview: null };
  return {
    policy_id: buyerPolicy(n),
    buyer_account_id: stranger,
    state,
    // One is behind its events.
    last_stream_version: history.length - (n === policies.outdated ? 1 : 0),
  };
}
const member = (n: number, policy: number): Row => ({
  offer_id: offer(n),
  policy_id: buyerPolicy(policy),
  buyer_account_id: stranger,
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
    ["marketplace_buyer_offer_policy_pages", [policies.active, policies.outdated, policies.paused].map(policyPage)],
    [
      "marketplace_buyer_offer_policy_memberships",
      [
        member(offers.unread, policies.unknown),
        member(offers.ofPaused, policies.paused),
        member(offers.outdated, policies.outdated),
        member(offers.unselected, policies.active),
        ...[held, applied, stale, heldFromTheStart, asAllowed].map((n) => member(n, policies.active)),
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
  ];
  for (const [table, rows] of tables) for (const row of rows) await insert(db, table, row);

  const store = createPostgresEventStore({ pool: db });
  const append = (streamId: string, events: readonly Row[]) =>
    store.appendToStream({
      streamId,
      expectedVersion: "no_stream",
      context: contextOf(stranger, id("usr", 3)),
      events: events as unknown as EventRecordToStore[],
    } as Parameters<typeof store.appendToStream>[0]);
  for (const [n, history] of Object.entries(policyHistories))
    await append(
      `marketplace.offer-policy-${buyerPolicy(Number(n))}`,
      history.map(([kind, change], index) => ({
        eventType: `marketplace.offer-policy.${kind}`,
        payload: { ...audit(Number(n), index), ...change },
      })),
    );
  // Of an offer's own events a match reads only which policy it is under.
  await append(`marketplace.offer-${offer(offers.boundUnseen)}`, [
    {
      eventType: "marketplace.offer.buyer-policy-bound",
      payload: {
        offerId: offer(offers.boundUnseen),
        buyerAccountId: stranger,
        policyId: buyerPolicy(policies.unlisted),
      },
    },
  ]);
}
