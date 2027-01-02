import { module as channelsModule } from "@chase-sets/channels";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Subject } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import { briefly, sellerTokens } from "./ebay-grants";
import { places, seedListedSlabs } from "./ebay-listed-slabs-seed";
import { seedNewListings } from "./ebay-new-listings-seed";
import { seedSetups } from "./ebay-setups-seed";
import { ebayPorts, ebaySettings } from "./ebay-notices";
import { composeTypeScriptApi } from "./hosts";

export type Kind = Readonly<{
  account?: keyof typeof accounts;
  /** They only let us read at eBay. */
  reads?: true;
  /** What the stream says after it was connected. */
  then?: readonly ("activated" | "paused" | "disconnected" | "torn")[];
  /** The places it sells from, and how often its seller had changed each by then. */
  bindings?: readonly Readonly<{ storageLocationId: string; revision: number }>[];
  /** The credential its stream names, where that is not its own. */
  names?: string;
  /** Which choice of theirs is kept beside it, where its stream holds one. None for no choice at all. */
  setup?: number;
  /** What befell its credential. */
  credential?: "damaged" | "gone" | "elsewhere";
}>;
/** Connections of every kind, each of a seller of its own at eBay. */
const kinds = {
  open: {},
  busy: {},
  paused: { then: ["activated", "paused"] },
  pending: { then: [] },
  disconnected: { then: ["activated", "disconnected"] },
  "read-only": { reads: true },
  "without-setup": { setup: 0 },
  "another-setup": { setup: 2 },
  [`${briefly}open`]: {},
  damaged: { credential: "damaged" },
  "without-credential": { credential: "gone" },
  elsewhere: { credential: "elsewhere" },
  stopped: {},
  torn: { then: ["torn"] },
  foreign: { account: "stranger" },
  /** The one whose seller has a shop full of cards here. */
  shop: {},
  /** The one whose seller makes stock of what eBay has of theirs. */
  slabs: {},
  /** The one whose photos at eBay go into drafts here. */
  pictured: {},
  /** The one whose listings at eBay are matched to what is here. */
  matched: {},
  /** Those whose sellers choose what they list with, for the first time and again. */
  beginning: { then: [], setup: 0 },
  located: { then: [], setup: 0 },
  choosing: {},
  dying: {},
} as const satisfies Readonly<Record<string, Kind>>;
export type ConnectionName = keyof typeof kinds;
export const connectionNames = Object.keys(kinds) as readonly ConnectionName[];
/** Those whose seller can be asked about at eBay. */
export const readable: readonly ConnectionName[] = [
  "open",
  "busy",
  "read-only",
  "stopped",
  "shop",
  "slabs",
  "pictured",
  "matched",
  "choosing",
  "dying",
];

/** Their ids, which the seed has given them by the time a case asks. */
const ids = new Map<string, string>();
export const connectionOf = (name: ConnectionName) => ids.get(name)!;
/** Sign-ins that are not finished, by what becomes of them. */
const attempts = [
  "first",
  "second",
  "third",
  "raced",
  "lost",
  "kept",
  "foreign",
  "over",
  "other-name",
  "other-place",
] as const;
const states = new Map<string, string>();
export const stateOf = (name: (typeof attempts)[number]) => states.get(name)!;

const at = "2026-12-30T11:00:00.000Z";
const fingerprint = `v1:${"0a".repeat(32)}`;
export const contextOf = (account: string) =>
  ({
    tenantId: "tnt_identity",
    audit: { performedByUserId: id("usr", 1), forAccountId: account },
  }) as unknown as EventStoreContext;

const choiceOf = (connectionId: string, setupGeneration: number) => ({
  connectionId,
  setupGeneration,
  policies: ["fulfillment", "payment", "return"].map((policyType) => ({
    policyType,
    policyId: `${policyType}-1`,
    materialFingerprint: fingerprint,
  })),
  locationPairs: [
    ...places.map((storageLocationId) => ({
      storageLocationId,
      merchantLocationKey: `at-${storageLocationId}`,
      materialFingerprint: fingerprint,
    })),
    { storageLocationId: "storage-1", merchantLocationKey: "warehouse-1", materialFingerprint: fingerprint },
    { storageLocationId: "storage-3", merchantLocationKey: "warehouse-3", materialFingerprint: fingerprint },
  ],
});

/** What became of a connection after its seller signed in. */
export async function settle(db: PgTransactionalPool, connectionId: string, kind: Kind) {
  const { account = "owner", then = ["activated"], setup = 1, credential, names } = kind;
  const { bindings = [{ storageLocationId: "storage-1", revision: 1 }] } = kind;
  const accountId = accounts[account];
  const store = createPostgresEventStore({ pool: db });
  const append = (streamId: string, expectedVersion: number | "no_stream", eventType: string, payload: JsonObject) =>
    store.appendToStream({
      streamId,
      expectedVersion,
      context: contextOf(accountId),
      events: [{ eventType, payload }],
    });
  const { rows } = await db.query<{ row_id: string }>(
    "SELECT row_id FROM channels_connection_credentials WHERE connection_id = $1",
    [connectionId],
  );
  for (const [index, what] of then.entries()) {
    const payload =
      what === "activated"
        ? {
            connectionId,
            credentialReference: names ?? rows[0]!.row_id,
            bindings,
          }
        : { connectionId, ...(what === "torn" && { more: 1 }) };
    const type = `channels.connection.${what === "torn" ? "paused" : what}`;
    await append(`channels.connection-${connectionId}`, index + 1, type, payload);
  }
  if (setup) {
    await append(
      `channels.ebay-seller-setup-${connectionId}`,
      "no_stream",
      "channels.ebay-seller-setup.selected",
      choiceOf(connectionId, 1),
    );
    await insert(db, "channels_ebay_seller_setup", {
      connection_id: connectionId,
      account_id: accountId,
      setup_generation: setup,
      selection: choiceOf(connectionId, setup),
      selected_at: at,
    });
  }
  const change = (sql: string) => db.query(sql, [connectionId]);
  if (credential === "damaged")
    await change(
      "UPDATE channels_connection_credentials SET tag = decode(repeat('00', 16), 'hex') WHERE connection_id = $1",
    );
  if (credential === "gone" || then.includes("disconnected"))
    await change("DELETE FROM channels_connection_credentials WHERE connection_id = $1");
  if (credential === "elsewhere") {
    await change("UPDATE channels_connection_credentials SET environment = 'production' WHERE connection_id = $1");
    await change(
      "UPDATE channels_ebay_seller_bindings SET environment = 'production' WHERE current_connection_id = $1",
    );
  }
  if (!then.includes("disconnected")) return;
  await change(
    `INSERT INTO channels_ebay_disconnect_records
        (connection_id, binding_id, account_id, remote_revocation, seller_instruction, disconnected_at)
      SELECT $1, binding_id, account_id, 'unconfirmed', 'remove-chase-sets-access', now()
      FROM channels_ebay_seller_bindings WHERE current_connection_id = $1`,
  );
  await change(
    `UPDATE channels_ebay_seller_bindings SET current_connection_id = NULL, credential_reference = NULL,
      capabilities = '[]' WHERE current_connection_id = $1`,
  );
}

/** Each line of an order: what it is of, how many, for how much, when, and how it stands. */
type Line = readonly [
  order: string,
  line: string,
  listing: string,
  quantity: number | null,
  price: string | null,
  state: string,
  more?: Readonly<{ detail?: string; cancelled?: true; checked_at?: string; variation?: string | null }>,
];
const lines: readonly Line[] = [
  ["unmapped", "1", "nobody-knows", 1, "2.00", "unmapped", { variation: null }],
  ["refused", "1", "card", null, null, "refused", { detail: "amount-unreadable" }],
  ["in-check", "1", "card", 1, "3.50", "in-check"],
  ["in-check", "2", "slab", null, "3.50", "in-check"],
  ["refunded", "1", "card", 2, "3.50", "recorded", { detail: "refunded", cancelled: true }],
  ["cancelled", "1", "slab", 1, "99.00", "recorded", { cancelled: true }],
  ["changed", "1", "card", 1, "3.50", "recorded", { detail: "quantity-changed" }],
  ["noted", "1", "card", 1, "3.50", "recorded", { detail: "nothing to look at" }],
  ["plain", "1", "card", 1, "3.50", "recorded"],
  ["waiting", "1", "card", 1, "3.50", "pending"],
  ["checked", "1", "nobody-knows", 1, "3.50", "unmapped", { checked_at: at }],
  ["two", "1", "card", 1, "3.50", "unmapped"],
  ["two", "2", "ended", null, null, "refused", { detail: "amount-unreadable" }],
  ["back", "1", "card", 1, "3.50", "in-check"],
  ["raced", "1", "card", 1, "3.50", "in-check"],
  ["lost", "1", "card", 1, "3.50", "in-check"],
  ["kept", "1", "card", 1, "3.50", "in-check"],
  ["failed", "1", "card", 1, "3.50", "in-check"],
  ["\u00e9", "\ud83d\ude00", "card", 1, "3.50", "in-check"],
];

async function seedSales(db: PgTransactionalPool) {
  const owner = { account_id: accounts.owner };
  const open = { connection_id: connectionOf("open"), ...owner };
  const far = "2199-01-01T00:00:00Z";
  await insert(db, "channels_ebay_order_reads", { ...open, due_at: far, read_through: "2026-12-30T10:00:00.123456Z" });
  const failing = { ...owner, due_at: far, failures: 2, problem: "access-denied" };
  for (const name of ["busy", "read-only"] as const)
    await insert(db, "channels_ebay_order_reads", { connection_id: connectionOf(name), ...failing });
  const link = (name: ConnectionName, listing: string, more: object = {}) =>
    insert(db, "channels_ebay_sale_links", {
      connection_id: connectionOf(name),
      ...owner,
      external_listing_id: listing,
      variation: "",
      listing_id: `listing-${listing}`,
      inventory_item_id: `item-${listing}`,
      counted_from: at,
      sales_from: at,
      ...more,
    });
  await link("open", "card", { check_due_at: far });
  await link("open", "slab");
  await link("open", "ended", { ended_at: at, check_due_at: far });
  await link("busy", "card-of-busy");
  // What went wrong a long time after the last listing ended is nobody's matter.
  await link("read-only", "card-of-long-ago", {
    ended_at: "2026-01-01T00:00:00Z",
    counted_from: "2026-01-01T00:00:00Z",
    sales_from: "2026-01-01T00:00:00Z",
  });
  await insert(db, "channels_listing_publication_facts", {
    ...owner,
    listing_id: "listing-card",
    inventory_item_id: "item-card",
    catalog_item_id: "catalog-card",
    price_amount: "3.50",
    price_currency_code: "USD",
    quantity_cap: 4,
    selected_options: [],
    selected_option_key: "none",
    listing_status: "active",
    item_title: "parity-title \u732b",
    updated_at: at,
    listing_stream_version: 1,
  });
  for (const [n, [order, line, listing, quantity, price, state, more]] of lines.entries())
    await insert(db, "channels_ebay_order_lines", {
      ...open,
      order_id: order,
      line_item_id: line,
      external_listing_id: listing,
      variation: "",
      quantity,
      unit_price_amount: price,
      // Two were sold in one moment.
      sold_at: `2026-12-30T09:${String(10 + Math.floor(n / 2)).padStart(2, "0")}:00.${n % 4 ? "123456" : "5"}Z`,
      state,
      ...more,
    });
  // More than are told at once.
  await db.query(
    `INSERT INTO channels_ebay_order_lines
        (connection_id, account_id, order_id, line_item_id, external_listing_id, variation, quantity, unit_price_amount,
          sold_at, state)
      SELECT $1, $2, 'many-' || n, '1', 'card-of-busy', '', 1, '1.00', '2026-12-01Z'::timestamptz + n / 3 * interval '1 hour',
        'unmapped' FROM generate_series(1, 27) n`,
    [connectionOf("busy"), accounts.owner],
  );
  await insert(db, "channel_order_attention", {
    ...open,
    order_reference: "unmapped",
    reason: "channel-order-unmapped",
    generation: 3,
    affected_lines: [{ detail: null, identity: "1" }],
    opened_at: at,
  });
}

/** What became of labels: more than are told at once, and some of every kind. */
const seedLabels = (db: PgTransactionalPool) =>
  db.query(
    `INSERT INTO channels_ebay_listing_labels
        (connection_id, listing_id, account_id, title, item_id, label, status, message, asked_at)
      SELECT $1, n::text, $2, CASE WHEN n % 7 > 0 THEN 'Card ' || n % 11 END, 'item-' || n, 'label' || n,
        (ARRAY['sending', 'accepted', 'unknown', 'set', 'refused', 'changed', 'not-sent', 'not-set', 'replaced', 'ended'])[n % 10 + 1],
        CASE WHEN n % 10 = 4 THEN 'eBay said no \u00e9' END, '2026-12-01Z'::timestamptz + n / 20 * interval '1 hour'
      FROM generate_series(1, 207) n`,
    [connectionOf("busy"), accounts.owner],
  );

export const ebaySellers: Subject = {
  context: "channels",
  mount: "ebay-sellers",
  others: ["inventory", "marketplace"],
  hearsEbay: true,
  grants: {
    channels: [
      `SELECT ON event_store_events, event_store_streams, channels_ebay_seller_bindings, channels_ebay_disconnect_records,
        channels_ebay_credential_refresh, channels_connection_credentials, channels_ebay_seller_setup,
        channels_ebay_sale_links, channels_ebay_order_lines, channels_ebay_order_reads,
        channels_listing_publication_facts, channels_ebay_label_runs, channels_ebay_listing_labels,
        channels_ebay_oauth_attempts, channel_order_observations, channel_fulfillment_observations,
        channel_order_attention, channels_ebay_new_listings, channels_ebay_listing_checks, channels_ebay_setup_cycles,
        channels_connection_publication_settings, channels_inventory_item_facts, channels_inventory_hold_facts,
        channels_inventory_allocation_facts, channels_seller_availability_facts, channels_catalog_item_category_facts,
        channels_catalog_category_facts, channels_external_product_reference_facts, platform_policy_documents,
        channels_ebay_closed_accounts, channels_ebay_account_deletion_leases`,
      // A row that is locked needs the right to change it.
      "INSERT, UPDATE ON channels_ebay_listing_checks",
      "SELECT, INSERT, UPDATE ON channels_ebay_listing_census_reservations",
      `UPDATE ON event_store_streams, channels_ebay_seller_bindings, channels_ebay_oauth_attempts,
        channels_ebay_order_lines, channels_ebay_order_reads, channels_ebay_sale_links, channels_ebay_label_runs,
        channel_order_attention, channels_ebay_new_listings`,
      "SELECT, INSERT, UPDATE ON channels_ebay_stock_runs, channels_ebay_card_origins",
      "SELECT, INSERT, UPDATE, DELETE ON channels_ebay_listing_stock, channels_ebay_listing_photos",
      "INSERT ON channels_ebay_label_runs, channel_order_attention, channels_ebay_new_listings",
      // Who signs in, and what they let us do.
      "INSERT ON channels_ebay_oauth_attempts, channels_ebay_seller_bindings, channels_ebay_credential_refresh_outcomes",
      "INSERT, UPDATE ON channels_connection_credentials",
      "INSERT, DELETE ON channels_ebay_credential_refresh",
      // What a seller chooses, and what follows from it.
      "INSERT, UPDATE ON channels_ebay_seller_setup",
      "UPDATE ON channels_ebay_setup_cycles",
      "INSERT ON event_store_streams, event_store_events",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      "SELECT, INSERT, UPDATE ON channel_connection_health, channel_connection_attention",
      "SELECT, INSERT ON channel_health_observations",
      "SELECT ON platform_policy_document_history",
      "UPDATE ON platform_policy_documents",
      // The grants that end before a connection changes.
      "SELECT, INSERT ON event_configuration_store_identity, event_configuration_guard_history",
      "SELECT, INSERT, UPDATE ON event_configuration_journal_heads",
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events, event_projection_recovery_markers,
        event_subscription_applications, event_subscription_checkpoints`,
    ],
    inventory: [
      `SELECT ON inventory_items, inventory_storage_locations, inventory_catalog_items, event_store_events,
        event_configuration_store_identity`,
      `SELECT, INSERT, UPDATE ON inventory_certificate_holders, event_owner_stream_invalidations,
        event_store_streams`,
      "SELECT, UPDATE ON event_owner_stream_reservations",
      "SELECT, INSERT ON inventory_import_draft_listing_outbox",
      "INSERT ON event_store_events",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    marketplace: [
      "SELECT ON marketplace_listing_pages, platform_policy_documents, event_store_events",
      "SELECT, INSERT ON event_configuration_store_identity, event_configuration_guard_history",
      "SELECT, INSERT, UPDATE ON event_configuration_journal_heads",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "SELECT, UPDATE ON event_request_terminals",
      "INSERT ON event_store_events",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
  },
  seed: async (urls) => {
    const ebay = ebayPorts(ebaySettings);
    const { pools, runtime, close } = composeTypeScriptApi(
      urls,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ebay,
    );
    try {
      const db = pools.channels!;
      const { ebayConnection } = runtime.services.channels as ReturnType<typeof channelsModule.createServices>;
      const begin = async (account: string, lists: boolean) => {
        const { authorizationUrl } = await ebayConnection!.start(account, lists);
        return new URL(authorizationUrl).searchParams.get("state")!;
      };
      for (const [name, kind] of Object.entries<Kind>(kinds)) {
        const account = accounts[kind.account ?? "owner"];
        const state = await begin(account, !kind.reads);
        const { connectionId } = await ebayConnection!.callback(account, state, name, contextOf(account));
        ids.set(name, connectionId);
        await settle(db, connectionId, kind);
      }
      await db.query(
        "UPDATE channels_ebay_credential_refresh SET last_outcome = 'terminal', due_at = NULL WHERE connection_id = $1",
        [connectionOf("stopped")],
      );
      for (const name of attempts)
        states.set(name, await begin(name === "foreign" ? accounts.stranger : accounts.owner, true));
      const attempt = (name: (typeof attempts)[number], change: string) =>
        db.query(`UPDATE channels_ebay_oauth_attempts SET ${change} WHERE state_hash = encode(sha256($1), 'hex')`, [
          Buffer.from(stateOf(name)),
        ]);
      await attempt("over", "created_at = '2026-12-01Z', expires_at = '2026-12-01T00:10:00Z'");
      await attempt("other-name", "ru_name = 'another-name'");
      await attempt("other-place", "environment = 'production'");
      await seedSales(db);
      await seedLabels(db);
      const shop = (name: ConnectionName, accountId: string) => ({ connectionId: connectionOf(name), accountId });
      await seedNewListings(db, pools.marketplace!, shop("shop", accounts.owner), shop("foreign", accounts.stranger));
      await seedListedSlabs(
        { channels: db, inventory: pools.inventory!, marketplace: pools.marketplace! },
        shop("slabs", accounts.owner),
        shop("pictured", accounts.owner),
        accounts.stranger,
      );
      await seedSetups(db, pools.inventory!, shop("choosing", accounts.owner));
      const { callers, tokens } = await seedCallers(pools.auth!, pools.identity!);
      return { callers, secrets: [...tokens, ...states.values(), ...Object.values(sellerTokens)] };
    } finally {
      await close();
    }
  },
};
