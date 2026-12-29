import { accounts, id } from "./callers";
import { facts as earned } from "./channels-earnings";
import { connections, listing, named, number, onChannel, print, words, type Row } from "./channels-words";
import { ago, day, hour, minute } from "./times";

const { selling, resting, quiet, ofRecovery, ofStranger } = connections;

/** One that was read both from the seller's history and as it was sold. */
const both = 7;
export const history = Array.from({ length: 45 }, (_, n) => n + 1);
export const untold = [both] as const;

const cents = (n: number) => 1_205 + n * 37;
const past = (n: number, change: Row = {}, facts: Row = {}) => ({
  account_id: accounts.owner,
  order_number: number(n),
  // Two at a time are of the same time.
  sold_at: ago(Math.floor(n / 2) * day),
  revision: (n % 3) + 1,
  source: n % 2 ? "file" : "scan",
  facts: {
    orderNumber: number(n),
    soldAt: ago(Math.floor(n / 2) * day),
    status: n % 5 ? "completed" : "cancelled",
    lines: Array.from({ length: n % 4 }, (_, line) => ({ quantity: line + 1, unitPriceAmount: `${n}.${10 + line}` })),
    gross: cents(n),
    fees: n % 3 ? cents(n) - 1_200 : null,
    shipping: n % 2 ? 0 : null,
    refund: n % 5 ? null : cents(n),
    ...facts,
  },
  ...change,
});

/** Stock keeping units, by who names them. */
export const skus = {
  exported: "8001",
  exportedBefore: "8002",
  listed: "8003",
  nameless: "8004",
  delisted: "8005",
} as const;
const line = (productId: string, skuId: string | null, quantity = 1) => ({ productId, skuId, quantity });
const identity = (productId: string, skuId: string | null) => JSON.stringify([productId, skuId]);
const about = (productId: string, skuId: string | null, detail: string | null = null) => ({
  identity: identity(productId, skuId),
  detail,
});

const five = [
  line("1", skus.exported, 2),
  line("2", skus.exportedBefore),
  line("3", skus.listed),
  line("4", skus.nameless),
  line("5", skus.delisted),
];
let sequence = 0;
const observation = (order: number | null, change: Row = {}, record: Row = {}) => {
  sequence += 1;
  return {
    provider_event_id: `event-${sequence}`,
    connection_id: named(selling),
    account_id: accounts.owner,
    sequence,
    order_reference: order === null ? null : number(order),
    record: order === null ? null : { kind: "order", soldAt: ago(order * hour), lines: five, ...record },
    state: "completed",
    received_at: ago(hour),
    ...change,
  };
};
const attention = (order: number, reason: string, lines: readonly Row[], change: Row = {}) => ({
  account_id: accounts.owner,
  connection_id: named(selling),
  order_reference: number(order),
  reason,
  generation: 1,
  affected_lines: lines,
  opened_at: ago(hour),
  ...change,
});

/** The orders a seller has to look at, by what is special about each. The plain ones are numbered from 150. */
export const checks = {
  whole: 101,
  place: 102,
  mixed: 103,
  long: 104,
  unread: 105,
  twice: 106,
  reread: 107,
  foreign: 108,
} as const;
export const more = Array.from({ length: 15 }, (_, n) => 150 + n);
const answered = 120;

const snapshot = (n: number, change: Row = {}) => ({
  snapshot_id: `snapshot-${n}`,
  snapshot_generation: n,
  connection_id: named(selling),
  provider_key: "tcgplayer",
  surface: "live",
  parsed_row_count: 3,
  completeness: "unverified",
  ingested_at: ago(day),
  captured_at: ago(day),
  captured_at_source: "ingest",
  ...change,
});
const exported = (generation: number, row: number, sku: string, columns: Row) => ({
  snapshot_id: `snapshot-${generation}`,
  snapshot_generation: generation,
  connection_id: named(selling),
  provider_key: "tcgplayer",
  surface: "live",
  external_key: `product:${sku}`,
  condition_text: "Near Mint",
  total_quantity: 1,
  pending_quantity_delta: 0,
  price_amount_text: "1.00",
  price_amount_minor: 100,
  currency: "USD",
  reference_columns: columns,
  row_number: row,
  ingested_at: ago(day),
  captured_at: ago(day),
  captured_at_source: "ingest",
});

const pairing = (n: number, connection: number, change: Row = {}) => ({
  pairing_id: `pairing-${n}`,
  connection_id: named(connection),
  account_id: accounts.owner,
  user_id: id("usr", 1),
  state: "paired",
  revision: 1,
  code_expires_at: ago(day),
  grant_id: `grant-${n}`,
  created_at: ago(day),
  ...change,
});
const scan = (connection: number, n: number, change: Row = {}) => ({
  connection_id: named(connection),
  account_id: accounts.owner,
  scan_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  status: "importing",
  checked: 20,
  total: 45,
  due_at: ago(hour),
  last_attempt: ago(minute),
  last_read_at: ago(2 * minute),
  ...change,
});
/** A listing the names of a stock keeping unit may come from. */
const listed = (n: number, sku: string, change: Row = {}) => ({
  connection_id: named(selling),
  listing_id: listing(n),
  channel_listing_id: onChannel(n),
  external_listing_id: `tcgplayer:4:${sku}:9:Near Mint`,
  last_desired_intent: "publish",
  publish_state: "published",
  updated_at: ago(day),
  last_stream_version: 1,
  ...change,
});
const titled = (n: number, title: string) => ({
  listing_id: listing(n),
  account_id: accounts.owner,
  inventory_item_id: id("inv", n),
  catalog_item_id: id("cat", 950),
  quantity_cap: 1,
  selected_options: [],
  selected_option_key: "none",
  listing_status: "active",
  item_title: title,
  updated_at: ago(day),
  listing_stream_version: 1,
});

export const rows: Readonly<Record<string, readonly Row[]>> = {
  channel_connector_pairings: [
    pairing(1, selling),
    pairing(2, selling, { state: "closed", closed_at: ago(hour) }),
    pairing(3, ofRecovery, { account_id: accounts.recovery }),
    pairing(4, resting, { state: "code", grant_id: null, code_hash: print("a pairing code") }),
  ],
  channel_connector_liveness_authority: [
    {
      connection_id: named(selling),
      authority_generation: 1,
      live_pairing_id: "pairing-1",
      heartbeat_revision: 4,
      last_seen_at: ago(0),
      served_poll_window_seconds: 3_600,
      served_policy_identity: print("policy"),
      heartbeat_due_at: ago(-hour),
    },
  ],
  channel_tcgplayer_seller_bindings: [
    { connection_id: named(selling), account_id: accounts.owner, seller_digest: print("seller"), bound_at: ago(day) },
    {
      connection_id: named(ofRecovery),
      account_id: accounts.recovery,
      seller_digest: print("another"),
      bound_at: ago(day),
      mismatch_at: ago(hour),
    },
  ],
  channel_order_history_scans: [
    scan(selling, 1),
    scan(resting, 2, { status: "sign-in" }),
    scan(ofRecovery, 3, { account_id: accounts.recovery, status: "complete", total: null }),
  ],
  channel_order_history: [
    ...history.map((n) => past(n, {}, earned[n])),
    past(1, { account_id: accounts.stranger }, { lines: [{ quantity: 3, unitPriceAmount: "0.35" }] }),
  ],
  channel_order_absorption: [
    {
      connection_id: named(selling),
      account_id: accounts.owner,
      absorb_from: ago(3 * day),
      interval_from: ago(4 * day),
      snapshot_id: "snapshot-3",
      snapshot_captured_at: ago(3 * day),
      revision: 6,
      updated_at: ago(day),
    },
    { connection_id: named(quiet), account_id: accounts.owner, revision: 2, updated_at: ago(day) },
  ],
  channel_order_observations: [
    observation(both),
    observation(checks.whole),
    observation(checks.place),
    observation(checks.mixed),
    observation(checks.long, {}, { lines: [...five, line("6", null), line("7", "8007"), line("8", skus.exported)] }),
    observation(checks.twice),
    // What the last pull of the history says goes before what was read later.
    observation(checks.reread, { pull_id: "history-absorption.v1" }, { lines: [line("1", skus.exported, 9)] }),
    observation(checks.reread, { pull_id: "another" }),
    observation(checks.reread, {}, { kind: "cancellation" }),
    observation(checks.foreign, { account_id: accounts.stranger }),
    ...more.map((n) => observation(n, {}, { lines: [line("1", skus.exported)] })),
    // Two of one order are one gap, and one a seller is asked about, or has answered, is none.
    ...[201, 201, 202].map((n) => observation(n, { state: "gap", gap_reason: "parity" })),
    observation(null, { state: "gap", gap_reason: "parity" }),
    observation(answered, { state: "gap", gap_reason: "parity" }),
    observation(checks.whole, { state: "gap", gap_reason: "parity" }),
  ],
  channel_order_attention: [
    attention(checks.whole, "channel-order-unmapped", []),
    attention(checks.place, "channel-order-unmapped", [about("2", skus.exportedBefore, "storage-location-missing")]),
    attention(checks.mixed, "tcgplayer-order-unmapped", [
      about("1", skus.exported, "storage-location-missing"),
      about("4", skus.nameless),
    ]),
    attention(checks.long, "tcgplayer-order-identity-ambiguous", [{ identity: "order", detail: null }]),
    attention(checks.unread, "backdated-sale", [about("1", null)], { connection_id: named(quiet) }),
    attention(checks.twice, "insufficient-stock", [about("3", skus.listed)]),
    attention(checks.twice, "unknown-to-us", [about("5", skus.delisted)]),
    attention(checks.reread, "tcgplayer-order-in-snapshot-interval", []),
    attention(checks.foreign, "tcgplayer-order-cancelled", []),
    ...more.map((n) => attention(n, "channel-order-sale-absent", [about("1", skus.exported)])),
    attention(answered, "backdated-sale", [], { resolved_at: ago(hour), answer: "handled" }),
    attention(202, "backdated-sale", [], { resolved_at: ago(hour) }),
    attention(1, "backdated-sale", [], { connection_id: named(ofStranger), account_id: accounts.stranger }),
  ],
  channel_inventory_snapshots: [snapshot(1), snapshot(2), snapshot(3), snapshot(4, { surface: "staged" })],
  channel_inventory_snapshot_rows: [
    exported(1, 2, skus.exportedBefore, { "Product Name": "Before", "Set Name": "Jungle", Number: "1/64" }),
    exported(2, 2, skus.exported, { "Product Name": "Not this", "Set Name": "Jungle" }),
    exported(2, 3, skus.nameless, { "Product Name": "  ", "Set Name": " ", Number: "", Condition: " Near Mint " }),
    exported(3, 2, skus.exported, {
      "Product Name": ` ${words} `,
      "Set Name": "Base Set",
      Number: "4/102",
      Condition: "Near Mint Holofoil",
    }),
  ],
  channels_channel_listing_links: [
    listed(801, skus.listed),
    listed(802, skus.nameless),
    listed(803, skus.delisted, { last_desired_intent: "delist", publish_state: "delisted" }),
  ],
  channels_listing_publication_facts: [titled(801, "Listed"), titled(802, "Named by its listing"), titled(803, "Gone")],
};
