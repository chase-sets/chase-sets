import { accounts, id } from "./callers";
import { connections, listing, named, onChannel, print, toMillisecond, words, type Row } from "./channels-words";
import { ago, day, hour, minute } from "./times";

const { selling, ebay, resting, quiet, setup, ofStranger } = connections;

/** Listings a seller changed on the channel, by what is special about each. The plain ones are numbered from 100. */
export const edits = {
  sold: 1,
  unnamed: 2,
  odd: 3,
  once: 4,
  answered: 5,
  waiting: 6,
  sending: 7,
  repriced: 8,
  accepted: 9,
  unread: 10,
} as const;
/** What is open for the seller to answer: every plain one, and some of those above. */
export const plain = Array.from({ length: 48 }, (_, n) => 100 + n);
export const open = [edits.sold, edits.unnamed, edits.odd, edits.once, ...plain];
/** The same of another connection: one that may be sold, and one that is only priced otherwise. */
export const elsewhere = { sold: 700, repriced: 701 } as const;

const observed = (n: number) => print(`observed ${n}`);
const expected = (n: number) => print(`expected ${n}`);

const member = (n: number, change: Row = {}) => ({
  identity: `listing:${onChannel(n)}`,
  kind: "foreign-edit",
  settlement: "open",
  observedFingerprint: observed(n),
  expectedFingerprint: expected(n),
  decisionRevision: 2,
  ...change,
});
const found = [...Object.values(edits), ...plain];
const members = [
  ...found.map((n) => member(n, n === edits.accepted ? { settlement: "accepted" } : {})),
  member(301, { identity: "finding:gone", kind: "structural" }),
  member(302, { kind: "structural" }),
  member(303, { kind: "structural", settlement: "accepted" }),
  member(304, { identity: "finding:snapshot-age", kind: "structural" }),
];

const run = (connection: number, change: Row = {}) => ({
  connection_id: named(connection),
  account_id: accounts.owner,
  provider_key: "tcgplayer",
  environment: "production",
  state: "completed",
  generation: 4,
  revision: 9,
  run_fingerprint: print("run"),
  cadence_policy_revision: 1,
  next_due_at: ago(-hour),
  last_clean_run_at: ago(day),
  counts: { sourceUnavailable: 0, foreignEdit: found.length },
  updated_at: ago(hour),
  ...change,
});

const side = (amountMinor: number, quantity: number, currency = "USD") => ({ amountMinor, currency, quantity });
const item = (n: number, change: Row = {}) => ({
  connection_id: named(selling),
  channel_listing_id: onChannel(n),
  listing_id: listing(n),
  run_generation: 4,
  classification: "foreign-edit",
  observed_fingerprint: observed(n),
  expected_material_fingerprint: expected(n),
  settled: false,
  updated_at: ago(hour),
  revision: 3,
  compared_values: { observed: side(1_205 + n, 3), expected: side(1_000, 3) },
  ...change,
});

const finding = (connection: number, n: number, change: Row = {}) => ({
  connection_id: named(connection),
  finding_id: `finding-${n}`,
  run_generation: 4,
  kind: "stale-snapshot",
  fingerprint: print(`finding ${n}`),
  open: true,
  safe_reason: "parity",
  updated_at: ago(hour),
  revision: 1,
  ...change,
});

export const link = (n: number, change: Row = {}) => ({
  connection_id: named(selling),
  listing_id: listing(n),
  channel_listing_id: onChannel(n),
  external_listing_id: `tcgplayer:4:${7_000 + n}:9:Near Mint`,
  last_desired_state_sequence: 2,
  last_desired_state_hash: expected(n),
  last_desired_intent: "publish",
  publish_state: "published",
  updated_at: ago(day),
  last_stream_version: 2,
  ...change,
});

export const fact = (n: number, change: Row = {}) => ({
  listing_id: listing(n),
  account_id: accounts.owner,
  inventory_item_id: id("inv", n),
  catalog_item_id: id("cat", 900),
  price_amount: "10.00",
  price_currency_code: "USD",
  quantity_cap: 3,
  selected_options: [],
  selected_option_key: "none",
  listing_status: "active",
  item_title: `Card ${String(n % 7)}`,
  item_subtitle: "Base Set",
  product_summary: "Near Mint, Holofoil",
  updated_at: ago(day),
  listing_stream_version: 1,
  ...change,
});

/** What was sent, or waits to be: some of a comparison's listings, some that are held, and some that ended. */
export const held = {
  session: 401,
  session2: 402,
  duplicate: 403,
  batch: 404,
  unavailable: 405,
  checking: 406,
} as const;
export const unconfirmed = [411, 412, 413, 414, 415] as const;
const digest = print("payload");
let sequence = 0;
export const operation = (n: number, change: Row = {}) => {
  sequence += 1;
  // Three at a time are of the same millisecond, which is how exactly this is stored.
  const occurred = 40 * minute + Math.floor(sequence / 3) * 7 * hour;
  return {
    operation_id: id("cop", sequence),
    connection_id: named(selling),
    channel_listing_id: onChannel(n),
    listing_id: listing(n),
    operation_kind: "update",
    listing_revision: 1,
    source_desired_state_sequence: 2,
    payload: { title: words },
    payload_digest: digest,
    status: "pending",
    revision: 1,
    next_attempt_at: ago(-hour),
    source_event_id: id("evt", sequence),
    source_stream_id: `channels.listing-${listing(n)}`,
    source_stream_version: 2,
    source_global_position: 50 + sequence,
    source_desired_state_hash: expected(n),
    source_occurred_at: ago(occurred),
    enqueued_at: toMillisecond(occurred - 1_250),
    ...change,
  };
};
const waits = (n: number, reason: string, change: Row = {}) =>
  operation(n, { last_rejection_code: `staged-${reason}`, ...change });
const sending = { status: "in-flight", attempt_id: "try-1", claimed_until: ago(-minute), attempt_count: 1 };
const ended = (state: "succeeded" | "failed", claimant: string, after: number, change: Row = {}) => ({
  status: state,
  claimant_kind: claimant,
  attempt_count: 1,
  terminal_at: ago(after),
  link_write_state: state === "succeeded" ? "applied" : "pending",
  ...change,
});
const lost = { terminal_reason: "outcome-unknown", last_rejection_code: "outcome-unknown" };
/** The operation that stopped each lane. */
const stopped = [held.checking, ...unconfirmed].map((n) => operation(n, ended("failed", "connector", minute, lost)));
const operations = [
  ...stopped,
  // It took three before one was given up.
  ...unconfirmed.flatMap((n) => [1, 2].map(() => operation(n, ended("failed", "manual", 2 * minute, lost)))),
  ...[held.checking, unconfirmed[0], unconfirmed[1]].map((n) =>
    operation(n, { source_desired_state_sequence: 3, source_stream_version: 3 }),
  ),
  ...unconfirmed.slice(2).map((n) => operation(n, { operation_origin: "repush" })),
  waits(held.session, "session"),
  waits(held.session, "session", {
    operation_origin: "repush",
    source_desired_state_sequence: 3,
    source_stream_version: 3,
  }),
  waits(held.session2, "session", { connection_id: named(quiet) }),
  waits(held.duplicate, "duplicate"),
  waits(held.batch, "batch"),
  waits(held.batch + 20, "batch"),
  waits(held.batch + 21, "batch"),
  waits(held.unavailable, "unavailable", { ...sending, claimant_kind: "inline", claim_owner_id: "worker" }),
  // One nobody has words for, and one of a connection that is not active.
  waits(held.duplicate + 30, "moonlight"),
  waits(held.duplicate + 31, "overflow", { connection_id: named(resting) }),
  waits(held.duplicate + 32, "overflow", { connection_id: named(ofStranger) }),
  operation(edits.waiting),
  operation(edits.sending, {
    ...sending,
    claimant_kind: "connector",
    claim_owner_id: "connector",
    reservation_id: "reservation",
  }),
  ...[1, 3, 9, 27, 81].map((seconds) => operation(500, ended("succeeded", "inline", 39 * minute - seconds * 1_000))),
  operation(
    501,
    ended("failed", "inline", minute, { terminal_reason: "rejected", last_rejection_code: "rate-limited" }),
  ),
  ...[2, 5].map((seconds) => operation(502, ended("succeeded", "manual", seconds * 1_000))),
  // Longer ago than the summary looks unless it is told to.
  operation(503, {
    ...ended("succeeded", "connector", 39 * day),
    source_occurred_at: ago(40 * day),
    enqueued_at: ago(40 * day - 500),
  }),
  operation(504, { connection_id: named(ebay), operation_kind: "publish" }),
];
export const logged = operations.filter(({ connection_id }) => connection_id === named(selling)).length;

const lane = (n: number, blocked: Row) => ({
  connection_id: blocked.connection_id,
  channel_listing_id: onChannel(n),
  blocked_operation_id: blocked.operation_id,
  blocked_reason: "outcome-unknown",
  blocked_at: ago(minute),
});

/** Listings that cannot be published as they are. */
const blocked = Array.from({ length: 27 }, (_, n) => 600 + n);
const reviews = ["proposed", "rejected", "revoked", "accepted", "auto-accepted"] as const;
/** Numbers as PostgreSQL keeps them, which is not how a server writes them. */
const numbers = '{"whole":1.0,"small":1e-7,"large":1e21,"exact":12345678901234567890,"minus":-0.0}';
const mapping = (connection: number, n: number) => ({
  connection_id: named(connection),
  dimension: (["condition", "category", "attribute"] as const)[n % 3],
  source_key: n === 0 ? words : `source ${n}`,
  target_key: n % 5 < 3 ? null : `target ${n}`,
  confidence_tier: (["low", "medium", "high", "manual"] as const)[n % 4],
  review_status: reviews[n % 5],
  provenance: "compose-discovered",
  // The driver takes a text for JSON as it is.
  evidence: n === 1 ? numbers : { samples: [words, n] },
  updated_at: ago(day),
  last_stream_version: n + 1,
});

const settings = (connection: number, change: Row = {}) => ({
  connection_id: named(connection),
  title_prefix: "",
  title_suffix: words,
  description_footer: "Ships in two days",
  // The empty value of a column that is never empty.
  category_allowlist: "null",
  excluded_listing_ids: [listing(1), listing(2)],
  updated_at: ago(day),
  last_stream_version: 40,
  ...change,
});

/** Cards a seller has, by whether their market was looked at. */
export const cards = {
  fresh: 901,
  stale: 902,
  never: 903,
  byListing: 904,
  unlinked: 905,
  tooFar: 906,
  bare: 907,
  matched: 910,
} as const;
const card = (n: number) => id("cat", n);
const stock = (n: number, card: string, change: Row = {}) => ({
  item_id: id("inv", 1_000 + n),
  account_id: accounts.owner,
  catalog_item_id: card,
  storage_location_id: null,
  total_quantity: 2,
  updated_at: ago(day),
  item_stream_version: 1,
  ...change,
});
const reference = (n: number, key: string, change: Row = {}) => ({
  provider_key: "tcgplayer",
  external_key: key,
  catalog_item_id: card(n),
  link_state: "linked",
  updated_at: ago(day),
  reference_stream_version: 1,
  ...change,
});
const sku = (n: number, key: string, change: Row = {}) => ({
  ...reference(n, key, change),
  selected_options: [],
  selected_option_key: "none",
});
const asked = (n: number, checks: Readonly<Record<string, string>> | null, change: Row = {}) => ({
  request_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  connection_id: named(selling),
  account_id: accounts.owner,
  pairing_id: "pairing",
  grant_id: "grant",
  request: {},
  catalog_items: { 501: card(cards.fresh), 502: card(cards.stale), 503: card(cards.never), 504: card(cards.byListing) },
  currency_code: "USD",
  issued_at: ago(day),
  expires_at: ago(hour),
  admitted_digest: print("admitted"),
  admitted_at: ago(hour),
  product_checks: checks,
  ...change,
});

export const rows: Readonly<Record<string, readonly Row[]>> = {
  channel_reconciliation_state: [
    run(selling, { drift_generation: { generation: 4, fingerprint: print("generation"), members } }),
    run(ebay, {
      provider_key: "ebay",
      environment: "sandbox",
      state: "running",
      lease_expires_at: ago(-minute),
      counts: { sourceUnavailable: 2 },
    }),
    run(resting, { state: "due", generation: 0, revision: 1 }),
    run(quiet, {
      state: "bounded-unknown",
      counts: {},
      drift_generation: { generation: 4, fingerprint: null, members: Object.values(elsewhere).map((n) => member(n)) },
    }),
    run(ofStranger, { account_id: accounts.stranger, state: "idle", counts: {} }),
  ],
  channel_reconciliation_items: [
    ...plain.map((n) => item(n)),
    item(edits.sold, { compared_values: { observed: side(1_000, 1), expected: side(1_000, 3) } }),
    item(elsewhere.sold, {
      connection_id: named(quiet),
      compared_values: { observed: side(1_000, 1), expected: side(1_000, 3) },
    }),
    item(elsewhere.repriced, { connection_id: named(quiet) }),
    item(edits.unnamed, { compared_values: { observed: side(0, 2), expected: side(99_999_999_999, 0) } }),
    item(edits.odd, { compared_values: { observed: side(5, 1, "EUR"), expected: side(-5, 1) } }),
    item(edits.once),
    item(edits.answered),
    item(edits.waiting),
    item(edits.sending),
    item(edits.repriced),
    item(edits.accepted, { settled: true }),
    item(edits.unread, { compared_values: null }),
    item(302, { classification: "structural", observed_fingerprint: null }),
    item(303, { classification: "in-sync", settled: true }),
  ],
  channel_reconciliation_findings: [
    ...Array.from({ length: 55 }, (_, n) => finding(quiet, n, n % 2 ? { kind: "persistent-sale-gap" } : {})),
    finding(selling, 1),
    finding(selling, 2, { kind: "backdated-sale", channel_listing_id: onChannel(302) }),
    finding(selling, 3, { kind: "persistent-sale-gap", open: false }),
  ],
  channel_drift_decisions: [
    ...[edits.once, edits.answered].map((n) => ({
      connection_id: named(selling),
      channel_listing_id: onChannel(n),
      revision: n === edits.once ? 2 : 3,
      repush_requested: n === edits.answered,
      last_operation_id: n === edits.answered ? id("cop", 999) : null,
      updated_at: ago(hour),
    })),
    {
      connection_id: named(selling),
      channel_listing_id: onChannel(edits.accepted),
      revision: 1,
      accepted_observed_fingerprint: observed(edits.accepted),
      accepted_expected_material_fingerprint: expected(edits.accepted),
      accepted_at_run_generation: 3,
      updated_at: ago(hour),
    },
  ],
  channel_outbound_operations: operations,
  channel_outbound_lanes: [
    ...stopped.map((of, n) => lane([held.checking, ...unconfirmed][n]!, of)),
    { connection_id: named(selling), channel_listing_id: onChannel(500), generation: 2, cleared_at: ago(hour) },
  ],
  channels_channel_listing_links: [
    ...plain.map((n) => link(n)),
    ...Object.values(edits).map((n) =>
      link(n, n === edits.repriced ? { last_desired_state_hash: print("later") } : {}),
    ),
    ...[...Object.values(held), ...unconfirmed].map((n) =>
      link(n, n === held.session2 ? { connection_id: named(quiet) } : {}),
    ),
    ...blocked.map((n) =>
      link(n, {
        external_listing_id: null,
        publish_state: "blocked",
        blocking_reason_codes: n % 2 ? ["unmapped-condition", "no-price"] : [],
      }),
    ),
    ...Object.values(elsewhere).map((n) => link(n, { connection_id: named(quiet) })),
    link(640, { connection_id: named(ebay), external_listing_id: null, publish_state: "blocked" }),
    link(641, { connection_id: named(ebay), external_listing_id: "v1|1|0", publish_state: "blocked" }),
    // Only a listing says which product this card is.
    link(650, { external_listing_id: "tcgplayer:12:product:9004:9:Near Mint" }),
  ],
  channels_listing_publication_facts: [
    ...plain.map((n) => fact(n)),
    ...[edits.sold, edits.odd, edits.once, ...Object.values(held), ...unconfirmed, ...blocked].map((n) => fact(n)),
    fact(edits.unnamed, { item_title: null, item_subtitle: null, product_summary: null }),
    fact(650, { catalog_item_id: card(cards.byListing), item_title: words }),
  ],
  channels_channel_mappings: [
    ...Array.from({ length: 95 }, (_, n) => mapping(selling, n)),
    mapping(ebay, 2),
    mapping(ebay, 3),
  ],
  channels_connection_publication_settings: [
    settings(selling),
    settings(ebay, {
      title_prefix: words,
      category_allowlist: ["cards", "sealed"],
      excluded_listing_ids: [],
      publish_quantity_cap: 4,
      low_stock_withhold_units: 1,
      price_increase_percent: 12,
      last_stream_version: 3,
    }),
  ],
  channels_connection_shipped_message_settings: [
    { connection_id: named(ebay), enabled: false, template: words, updated_at: ago(day), last_stream_version: 9 },
  ],
  channels_inventory_item_facts: [
    ...Object.values(cards).map((n) => stock(n, card(n))),
    stock(1, card(cards.fresh)),
    stock(2, card(908), { total_quantity: 0 }),
    stock(3, card(909), { account_id: accounts.stranger }),
  ],
  channels_external_catalog_item_reference_facts: [
    reference(cards.fresh, "product:501"),
    reference(cards.stale, "product:502:foil"),
    reference(cards.never, "product:503"),
    reference(cards.byListing, "product:504"),
    reference(cards.unlinked, "product:505", { link_state: "unlinked" }),
    reference(cards.tooFar, "product:9999999999"),
    reference(cards.matched, "product:506"),
  ],
  channels_external_product_reference_facts: [
    sku(cards.fresh, "sku:9001"),
    sku(cards.stale, "sku:9002"),
    sku(cards.never, "sku:9003"),
    sku(cards.unlinked, "sku:9005"),
    sku(cards.tooFar, "sku:9006"),
    sku(908, "sku:9008", { link_state: "unlinked" }),
  ],
  channel_seller_market_evidence_requests: [
    asked(1, { 501: ago(3 * hour), 502: ago(30 * hour) }),
    asked(2, { 501: ago(90 * minute + 30_000), 502: ago(26 * hour) }),
    // What was kept too long, was never let in, and is of another connection.
    asked(3, { 503: ago(hour) }, { expires_at: ago(8 * day) }),
    asked(4, { 503: ago(hour) }, { admitted_at: null, admitted_digest: null }),
    asked(5, { 503: ago(hour) }, { connection_id: named(setup) }),
    // Five sales of a card are all of them only as far as is known.
    asked(6, null, { five_sales_products: "{501,503}" }),
    asked(7, null, { five_sales_products: "{504}", admitted_at: ago(25 * hour) }),
  ],
};
