import { createHash } from "node:crypto";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Fixture } from "./bench";
import { carts, seedCarts } from "./checkout-cart-fixtures";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import { guest } from "./ordering-fixtures";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;

const words = "Glurak: “Rúnir” 🐉 <b>&amp;</b> \\ \"\t'";
/** What only one account may see. No log holds it. */
const ownWords = "parity-own-words";
const clientSecret = "pi_parity_secret_parity";

/** How many events each context has that Checkout follows. */
export const noted = {
  marketplace: 4,
  settlement: 2,
  checkout: 5,
  catalog: 3,
  ordering: 2,
  inventory: 1,
  identity: 2,
  payments: 3,
} as const;

/** Somebody without an account, and another. */
export const anonymous = { one: "anon_parity-one", other: "anon_parity-other" } as const;

const product = (n: number) => `prd_parity_${n}`;
export const offerId = (n: number) => id("ofr", n);
/** Offers, by what is special about each. */
export const offers = {
  plain: 1,
  tooMany: 2,
  free: 3,
  held: 4,
  bestRatio: 5,
  otherCurrency: 11,
  withoutListing: 12,
  accepted: 13,
  withoutVersion: 14,
  ofSuspended: 15,
  ofUnknown: 16,
  ofAway: 17,
  withoutCurrency: 18,
} as const;
const buyers = { rated: id("acc", 71), away: id("acc", 72), suspended: id("acc", 73), unknown: id("acc", 74) } as const;
const offer = (n: number, change: Row = {}) => ({
  offer_id: offerId(n),
  buyer_account_id: buyers.rated,
  catalog_catalog_item_id: id("cat", n),
  product_id: product(1),
  item_title: words,
  item_subtitle: "Base Set",
  selected_options: [{ dimensionId: "dim_1", optionId: "opt_1", label: "Near Mint" }],
  product_summary: "Near Mint",
  price_amount: "7.5",
  price_currency_code: "USD",
  quantity_requested: 1,
  created_at: ago(2 * day),
  updated_at: ago(day),
  last_stream_version: 3,
  ...change,
});
const offerRows: readonly Row[] = [
  offer(offers.plain),
  offer(offers.tooMany, { quantity_requested: 99, selected_options: "{}", item_subtitle: null, product_summary: null }),
  offer(offers.free, { product_id: product(2), price_amount: "0" }),
  offer(offers.held, { product_id: product(3), quantity_requested: 2, buyer_account_id: accounts.stranger }),
  offer(offers.bestRatio, { product_id: product(4), price_amount: "33.33" }),
  offer(offers.otherCurrency, { price_currency_code: "EUR", quantity_requested: 99 }),
  offer(offers.withoutListing, { product_id: product(9) }),
  offer(offers.accepted, {
    status: "accepted",
    accepted_seller_account_id: accounts.owner,
    accepted_at: ago(hour),
  }),
  offer(offers.withoutVersion, { last_stream_version: 0 }),
  offer(offers.ofSuspended, { buyer_account_id: buyers.suspended }),
  offer(offers.ofUnknown, { buyer_account_id: buyers.unknown }),
  offer(offers.ofAway, { buyer_account_id: buyers.away }),
  offer(offers.withoutCurrency, { price_currency_code: null }),
];
const listing = (n: number, of: number, change: Row = {}) => ({
  listing_id: id("lst", n),
  seller_account_id: accounts.owner,
  product_id: product(of),
  catalog_catalog_item_id: id("cat", of),
  price_amount: "10.00",
  price_currency_code: "USD",
  listing_stream_version: n,
  listing_quantity_cap: 4,
  status: "active",
  updated_at: ago(n * hour),
  ...change,
});
const listings: readonly Row[] = [
  listing(1, 1),
  listing(2, 1, { price_amount: "9.99" }),
  listing(3, 1, { price_amount: "8.00", status: "paused" }),
  listing(4, 1, { price_amount: "8.00", seller_account_id: accounts.stranger }),
  listing(5, 1, { price_amount: "8.00", price_currency_code: null }),
  listing(6, 2, { price_amount: "0" }),
  // One of three is left to sell.
  listing(7, 3, { supply_total_quantity: 3, active_held_quantity: 2 }),
  listing(8, 4, { price_amount: "100.00" }),
  // Of the same price, and seen later.
  listing(9, 4, { price_amount: "66.67", updated_at: ago(hour) }),
  listing(10, 4, { price_amount: "66.67", updated_at: ago(2 * hour) }),
];
const sellerAccount = (account: string, change: Row = {}) => ({
  account_id: account,
  display_name: words,
  slug: account.toLowerCase(),
  ...change,
});
const sellerAccounts: readonly Row[] = [
  sellerAccount(buyers.rated, { average_rating: "4.750", review_count: 12, rating_count: 12 }),
  sellerAccount(accounts.stranger),
  sellerAccount(buyers.away),
  sellerAccount(buyers.suspended, { status: "suspended" }),
];

const line = (n: number, change: Row = {}) => ({
  seller_account_id: accounts.owner,
  line_id: id("sll", n),
  line_type: "product",
  catalog_catalog_item_id: id("cat", n),
  product_id: product(n),
  item_title: `Card ${n}`,
  quantity: 2,
  created_at: ago((10 + n) * day),
  updated_at: ago(n * hour),
  ...change,
});
/** The Offer asks for more than the line says. */
const offered = {
  line_type: "selected-offer",
  buyer_account_id: buyers.rated,
  buyer_display_name: words,
  offer_price_amount: "7.50",
  offer_price_currency_code: "USD",
  offer_stream_version: "3",
};
/** How many the lines of each come to. */
export const counted = { owner: 99 + 2 + 2 + 2 + 3, stranger: 7, guest: 4 } as const;
const lines: readonly Row[] = [
  line(1, { ...offered, offer_id: offerId(offers.tooMany) }),
  line(2, { ...offered, offer_id: offerId(999), offer_stream_version: "9007199254740991" }),
  // An Offer that is not what the line is for.
  line(3, { offer_id: offerId(offers.otherCurrency), selected_options: "{}", item_subtitle: words }),
  line(4, {
    line_type: "bundle",
    fallback_mode: "other",
    quantity: 3,
    selected_options: '[{"optionId":"opt_1","more":1.0}, null, "x"]',
  }),
  // Of the same time as the first.
  line(5, {
    updated_at: ago(hour),
    listing_id: id("lst", 1),
    listing_price_amount: "10.00",
    listing_price_currency_code: "USD",
    listing_stream_version: "1",
    fallback_mode: "create-listing",
    minimum_listing_price_amount: "4.00",
    product_summary: ownWords,
  }),
  line(6, { seller_account_id: accounts.stranger, quantity: 7 }),
  line(7, { seller_account_id: anonymous.one, quantity: 4 }),
  line(8, { seller_account_id: accounts.recovery }),
];
const confirmation = (n: number, change: Row = {}) => ({
  seller_account_id: accounts.owner,
  confirmation_id: id("slc", n),
  confirmed_at: ago(day),
  readiness_evidence: { status: "ready", checkedAt: "2026-12-01T10:00:00.000Z" },
  seller_evidence: { note: ownWords },
  handoff_summary: { acceptedOfferCount: 1, exact: 1.5 },
  ...change,
});
const confirmations: readonly Row[] = [
  confirmation(1),
  // Of the same time.
  confirmation(2, { handoff_summary: '{"lines":[1,2.0,null],"text":"Rúnir"}' }),
  confirmation(3, { confirmed_at: ago(2 * day) }),
  confirmation(4, { seller_account_id: accounts.stranger, handoff_summary: "null", readiness_evidence: "null" }),
];
const readiness: readonly Row[] = [
  { account_id: accounts.owner, status: "ready", updated_at: ago(day) },
  {
    account_id: accounts.stranger,
    status: "restricted",
    missing_requirements: '["provider-onboarding", 1, null, ["a"]]',
    updated_at: null,
  },
  { account_id: accounts.platform, status: "closed", missing_requirements: "{}", updated_at: ago(day) },
];
const address = (n: number, change: Row = {}) => ({
  shipping_address_id: id("adr", n),
  account_id: accounts.owner,
  label: words,
  recipient_name: ownWords,
  line1: "1 Main St",
  city: "Austin",
  state: "TX",
  postal_code: "78701",
  country: "US",
  updated_at: ago(day),
  ...change,
});
const addresses: readonly Row[] = [
  // Of the same time.
  address(2),
  address(1),
  address(3, { is_default: true, updated_at: ago(3 * day), company: words, line2: "2", phone: "1", email: "a@b.test" }),
  address(4, { is_archived: true }),
  address(5, { updated_at: ago(hour) }),
  address(6, { account_id: accounts.stranger }),
];

export const paymentId = (n: number) => id("pay", n);
export const sessionId = (n: number) => id("chk", n);
/** Payments by what is special about each. The session of the same number is for it. */
export const summaries = {
  pending: 1,
  captured: 2,
  withoutSecret: 3,
  withEmptySecret: 4,
  ofStranger: 5,
  ofGuest: 6,
  ofNobody: 7,
} as const;
/** Sessions without a payment to read, or with another's. */
export const sessions = { withoutPayment: 21, ofUnknownPayment: 22, ofAnother: 23, forAnothersPayment: 24 } as const;
/** The session of the guest. */
export const guestSession = 31;
const summary = (n: number, change: Row = {}) => ({
  payment_id: paymentId(n),
  buyer_account_id: accounts.owner,
  amount: "15.50",
  currency_code: "usd",
  processor_client_secret: clientSecret,
  status: "pending-confirmation",
  created_at: ago(day),
  ...change,
});
const summaryRows: readonly Row[] = [
  summary(summaries.pending, { marketplace_checkout_fee_amount: "0.62" }),
  summary(summaries.captured, { status: "captured", amount: words, marketplace_checkout_fee_amount: "0.00" }),
  summary(summaries.withoutSecret, { processor_client_secret: null }),
  summary(summaries.withEmptySecret, { processor_client_secret: "" }),
  summary(summaries.ofStranger, { buyer_account_id: accounts.stranger }),
  summary(summaries.ofGuest, { buyer_account_id: guest }),
  summary(summaries.ofNobody, { buyer_account_id: null }),
];
const session = (n: number, change: Row = {}) => ({
  session_id: sessionId(n),
  buyer_account_id: accounts.owner,
  source_type: "cart",
  shipping_option: "standard",
  payment_id: paymentId(n),
  created_at: ago(day),
  updated_at: ago(day),
  ...change,
});
const sessionRows: readonly Row[] = [
  ...Object.values(summaries).map((n) => session(n)),
  session(sessions.withoutPayment, { payment_id: null }),
  session(sessions.ofUnknownPayment, { payment_id: paymentId(999) }),
  session(sessions.ofAnother, { buyer_account_id: accounts.stranger, payment_id: paymentId(summaries.pending) }),
  session(sessions.forAnothersPayment, { payment_id: paymentId(summaries.ofStranger) }),
  session(guestSession, { buyer_account_id: guest, payment_id: paymentId(summaries.ofGuest) }),
];

const method = (n: number, change: Row = {}) => ({
  account_id: accounts.owner,
  instrument_id: id("sci", n),
  payment_method_category: "card",
  display_label: `Visa ${n}`,
  confirmation_experience: "trusted-payment-step",
  readiness: "ready",
  checkout_eligible: true,
  created_at: ago(2 * day),
  updated_at: ago(n * hour),
  published_at: ago(day),
  ...change,
});
const methods: readonly Row[] = [
  method(1),
  method(2, { is_default: true, display_label: words, payment_method_category: "bank-account" }),
  method(3, { updated_at: ago(hour) }),
  method(4, { checkout_eligible: false }),
  method(5, { readiness: "setup-required" }),
  method(6, { removed_at: ago(hour) }),
  method(7, { account_id: accounts.stranger }),
  method(8, { account_id: guest }),
];

/** An id a caller made up for a command. */
export const attemptId = (name: string) => `attempt_parity_${name.padEnd(16, "-")}`;
export const requestHash = "0123456789abcdef".repeat(4);
export type Command = Readonly<{ owner: string; kind: string; target: string; name: string }>;
const digest = (...texts: readonly string[]) => createHash("sha256").update(texts.join("\n")).digest("hex");
const fingerprint = ({ owner, kind, target, name }: Command) =>
  digest("checkout-command-attempt/v1", owner, kind, target, attemptId(name));
const command = (owner: string, name: string, kind = "cart.commands", target = "cart"): Command => ({
  owner,
  kind,
  target,
  name,
});
/** What was sent, by what is stored of it. */
export const commands = {
  committed: command(accounts.owner, "committed"),
  refused: command(accounts.owner, "refused", "sell-list-line", id("sll", 1)),
  opened: command(accounts.owner, "opened", "checkout-entry", "session"),
  notOpened: command(accounts.owner, "notOpened", "checkout-entry", "session"),
  other: command(accounts.owner, "other"),
  twice: command(accounts.owner, "twice"),
  ofAnotherType: command(accounts.owner, "ofAnotherType"),
  ofAnother: command(accounts.owner, "ofAnother"),
  withMore: command(accounts.owner, "withMore"),
  withoutLines: command(accounts.owner, "withoutLines"),
  oddLine: command(accounts.owner, "oddLine"),
  ofStranger: command(accounts.stranger, "ofStranger"),
  openedByGuest: command(guest, "openedByGuest", "checkout-entry", "session"),
  ofGuestCart: command(guest, "ofGuestCart"),
  anonymousCart: command(anonymous.one, "anonymousCart"),
  anonymousList: command(anonymous.one, "anonymousList", "sell-list-batch", "sell-list"),
} as const;
const told = (one: Command, change: Row = {}): Row => ({
  schemaVersion: 1,
  kind: one.kind,
  fingerprint: fingerprint(one),
  actorBinding: {
    kind: one.owner.startsWith("anon_") ? "anonymous" : "account",
    digest: digest("checkout-command-attempt-actor/v1", one.owner),
  },
  target: one.target,
  requestHash,
  ownerStatus: "committed",
  ...change,
});
const outcome = (index: number, change: Row = {}) => ({
  index,
  command: "add",
  outcome: "succeeded",
  lineId: id("cln", index + 1),
  status: "added",
  version: 3,
  message: null,
  ...change,
});
const vector = [
  outcome(0),
  outcome(1, { command: "remove", outcome: "conflict", status: null, message: words }),
  outcome(2, { command: "quantity", outcome: "error", lineId: null, status: null, version: 0 }),
];
const safe = { ownerStatus: "failed-safe", reason: "cart-changed" };
/** The events of each, and their type where it is not the one there is. */
const attempts: readonly (readonly [Command, readonly Row[], string?])[] = [
  [commands.committed, [told(commands.committed, { vector })]],
  [commands.refused, [told(commands.refused, safe)]],
  [commands.opened, [told(commands.opened, { sessionId: sessionId(1) })]],
  [commands.notOpened, [told(commands.notOpened, safe)]],
  [commands.other, [told(commands.other, { vector, requestHash: "f".repeat(64) })]],
  [commands.twice, [told(commands.twice, { vector }), told(commands.twice, { vector: [outcome(0)] })]],
  [commands.ofAnotherType, [told(commands.ofAnotherType, { vector })], "checkout.command-attempt.noted"],
  [commands.ofAnother, [told(commands.ofStranger, { vector })]],
  [commands.withMore, [told(commands.withMore, { vector, note: ownWords })]],
  [commands.withoutLines, [told(commands.withoutLines)]],
  [commands.oddLine, [told(commands.oddLine, { vector: [outcome(1)] })]],
  [commands.ofStranger, [told(commands.ofStranger, { vector })]],
  [commands.openedByGuest, [told(commands.openedByGuest, { sessionId: sessionId(guestSession) })]],
  [commands.ofGuestCart, [told(commands.ofGuestCart, { vector })]],
  [commands.anonymousCart, [told(commands.anonymousCart, { vector })]],
  [commands.anonymousList, [told(commands.anonymousList, { vector })]],
];

const contextOf = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
} as unknown as EventStoreContext;

async function seedTables(db: PgTransactionalPool) {
  const tables: readonly (readonly [string, readonly Row[]])[] = [
    ["checkout_sell_list_line_pages", lines],
    ["checkout_sell_list_confirmation_pages", confirmations],
    ["checkout_sell_payout_readiness_pages", readiness],
    ["checkout_ship_from_addresses", addresses],
    ["checkout_sell_offer_pages", offerRows],
    ["checkout_marketplace_seller_options", listings],
    ["checkout_seller_accounts", sellerAccounts],
    [
      "checkout_buyer_offer_standing",
      [
        { account_id: buyers.away, offers_away: true, away_stream_version: 2 },
        { account_id: buyers.rated, offers_away: false, away_stream_version: 2 },
      ],
    ],
    ["checkout_payment_summary_pages", summaryRows],
    ["checkout_session_pages", sessionRows],
    ["checkout_payment_affordance_pages", methods],
  ];
  for (const [table, rows] of tables) for (const row of rows) await insert(db, table, row);
}

export async function seedCheckout(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    await seedTables(api.pools.checkout);
    for (const source of Object.keys(noted) as (keyof typeof noted)[])
      await noteEvents(api.pools[source], source, noted[source]);
    const store = createPostgresEventStore({ pool: api.pools.checkout });
    for (const [one, results, eventType = "checkout.command-attempt.completed"] of attempts)
      await store.appendToStream({
        streamId: `checkout.command-attempt-v1-${fingerprint(one)}`,
        expectedVersion: "no_stream",
        context: contextOf,
        events: results.map((payload) => ({
          eventType,
          payload: JSON.parse(JSON.stringify(payload)) as Record<string, never>,
        })),
      });
    await seedCarts(api.pools.checkout);
    const named = [...Object.values(anonymous), ...Object.values(carts)];
    return { callers, secrets: [...tokens, ownWords, clientSecret, "Rúnir", ...named] };
  } finally {
    await api.close();
  }
}
