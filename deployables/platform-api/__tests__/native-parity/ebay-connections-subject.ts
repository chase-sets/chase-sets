import { module as channelsModule } from "@chase-sets/channels";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Subject } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import { channels } from "./channels-subject";
import { briefly, grant, sellerTokens } from "./ebay-grants";
import { ebayPorts, ebaySettings } from "./ebay-notices";
import { contextOf, settle, type Kind } from "./ebay-sellers-subject";
import { seedPlaces, shelves } from "./ebay-setups-seed";
import { composeTypeScriptApi } from "./hosts";

/** The settings of both hosts here. The native one says besides which eBay it was meant to ask. */
export const settings = { ...ebaySettings, NATIVE_EBAY_ENVIRONMENT: "sandbox" };

const from = (place: string, revision = 1) => [{ storageLocationId: place, revision }];
const bindings = from(shelves.main);
const sells = { bindings } as const;
const rests = { bindings, then: ["activated", "paused"] } as const;
/** Connections of every kind, each of a seller of its own at eBay, whose name their tokens bear. */
const kinds = {
  resting: rests,
  second: rests,
  [`${briefly}resting`]: rests,
  "without-setup": { ...rests, setup: 0 },
  "another-setup": { ...rests, setup: 2 },
  damaged: { ...rests, credential: "damaged" },
  "without-credential": { ...rests, credential: "gone" },
  elsewhere: { ...rests, credential: "elsewhere" },
  torn: { ...rests, then: ["activated", "torn"] },
  "put-away": { ...rests, bindings: from(shelves.archived) },
  changed: { ...rests, bindings: from(shelves.second) },
  "as-changed": { ...rests, bindings: from(shelves.second, 2) },
  "of-another": { ...rests, bindings: from(shelves.foreign) },
  unread: { ...rests, bindings: from(shelves.unread) },
  unnamed: { ...rests, names: "a-credential-nobody-has" },
  misnamed: rests,
  foreign: { ...rests, account: "stranger" },
  pending: { then: [], setup: 0 },
  selling: sells,
  paused: rests,
  full: sells,
  beside: sells,
  disconnected: { ...sells, then: ["activated", "disconnected"] },
  refused: sells,
  unknown: sells,
  busy: sells,
  patient: sells,
  broken: sells,
  odd: sells,
  moved: sells,
  silent: sells,
  over: sells,
  "damaged-end": { ...sells, credential: "damaged" },
  "gone-end": { ...sells, credential: "gone" },
  "elsewhere-end": { ...sells, credential: "elsewhere" },
  watched: sells,
  leased: sells,
  "leased-before": sells,
  returned: sells,
  waiting: sells,
  lost: sells,
  kept: sells,
  asked: sells,
  left: sells,
  few: sells,
  off: sells,
  "off-resting": rests,
  keyless: sells,
  "keyless-resting": rests,
  relayed: sells,
  "relayed-resting": rests,
  "raced-0": sells,
  "raced-1": sells,
  "raced-2": sells,
  "either-0": rests,
  "either-1": rests,
  "either-2": rests,
} as const satisfies Readonly<Record<string, Kind>>;
export type Name = keyof typeof kinds;
const ids = new Map<string, string>();
export const connectionOf = (name: Name) => ids.get(name)!;
/** One that says it is at real sellers' eBay, and never sold or is paused. */
export const live = { pending: id("chn", 901), resting: id("chn", 902) } as const;

const at = "2026-12-30T11:00:00.000Z";
const digest = (digit: string) => digit.repeat(64);

/** All that is kept for a connection, and for another beside it. */
async function fill(db: PgTransactionalPool, name: Name) {
  const own = { connection_id: connectionOf(name), account_id: accounts.owner };
  const made = (what: string) => `${what}-${name}`;
  await insert(db, "channels_ebay_order_reads", { ...own, due_at: "2199-01-01Z" });
  await insert(db, "channels_ebay_order_lines", {
    ...own,
    order_id: "order",
    line_item_id: "1",
    external_listing_id: made("listing"),
    variation: "",
    quantity: 1,
    unit_price_amount: "3.50",
    sold_at: at,
    state: "recorded",
  });
  await insert(db, "channels_ebay_new_listings", {
    ...own,
    listing_id: made("new"),
    photos: [],
    context: {},
    due_at: at,
  });
  await insert(db, "channel_order_attention", {
    ...own,
    order_reference: "order",
    reason: "channel-order-unmapped",
    generation: 1,
    affected_lines: [{ detail: null, identity: "1" }],
    opened_at: at,
  });
  for (const [reference, value] of [
    ["open", "open"],
    ["closed", "closed"],
  ])
    await insert(db, "channel_fulfillment_orders", {
      ...own,
      order_reference: reference,
      status: "ready",
      last_sequence: 1,
      provider_order_status: { surface: "ebay", value },
    });
  // Two cards came into stock from eBay, and the sales of one of them are counted there.
  for (const card of ["added", "managed"])
    await insert(db, "channels_ebay_listing_stock", {
      ...own,
      listing_id: made(card),
      listing: {},
      catalog_item_id: "catalog-card",
      grade_id: "grade",
      storage_location_id: shelves.main,
      status: "added",
      item_id: made(`item-${card}`),
      draft_id: made(`draft-${card}`),
      position: 1,
    });
  await insert(db, "channels_ebay_sale_links", {
    ...own,
    external_listing_id: made("managed"),
    variation: "",
    listing_id: made("here"),
    inventory_item_id: made("item-managed"),
    counted_from: at,
    sales_from: at,
  });
  for (const [status, more] of [
    ["pending", {}],
    ["in-flight", { attempt_id: "try", claimant_kind: "inline", claim_owner_id: "worker", claimed_until: at }],
    ["succeeded", { terminal_at: at }],
  ] as const)
    await insert(db, "channel_outbound_operations", {
      connection_id: own.connection_id,
      operation_id: made(status),
      channel_listing_id: made(`channel-${status}`),
      listing_id: made(status),
      operation_kind: "update",
      listing_revision: 1,
      source_desired_state_sequence: 1,
      payload: {},
      payload_digest: digest("a"),
      status,
      revision: 1,
      next_attempt_at: at,
      source_event_id: made(status),
      source_stream_id: made(status),
      source_stream_version: 1,
      source_global_position: 1,
      source_desired_state_hash: digest("b"),
      source_occurred_at: at,
      enqueued_at: at,
      ...more,
    });
}

/** A connection nobody could have made here: at the other of eBay's environments. */
const atLive = (db: PgTransactionalPool, connectionId: string, isPaused: boolean) => {
  const first = { connectionId, accountId: accounts.owner, providerKey: "ebay", environment: "production" };
  const activated = { connectionId, credentialReference: "a-credential", bindings };
  const event = (kind: string, payload: object) => ({
    eventType: `channels.connection.${kind}`,
    payload: JSON.parse(JSON.stringify(payload)),
  });
  return createPostgresEventStore({ pool: db }).appendToStream({
    streamId: `channels.connection-${connectionId}`,
    expectedVersion: "no_stream",
    context: contextOf(accounts.owner),
    events: [
      event("connected", { ...first, createdAt: at }),
      ...(isPaused ? [event("activated", activated), event("paused", { connectionId })] : []),
    ],
  });
};

const { channels: own = [], auth, marketplace } = channels.grants;
export const ebayConnections: Subject = {
  context: "channels",
  others: ["catalog", "marketplace", "inventory", "fulfillment", "ordering", "settlement"],
  hearsEbay: settings,
  grants: {
    channels: [
      ...own,
      // What a connection to eBay rests on, and what ends with it.
      `SELECT ON channels_ebay_seller_bindings, channels_ebay_seller_setup, channels_connection_credentials,
        channels_ebay_credential_refresh, channels_ebay_order_reads, channels_ebay_order_lines,
        channels_ebay_new_listings, channels_ebay_listing_stock`,
      `DELETE ON channels_connection_credentials, channels_ebay_credential_refresh, channels_ebay_order_reads,
        channels_ebay_order_lines, channels_ebay_sale_links, channels_ebay_new_listings, channel_order_attention`,
      "UPDATE ON channels_ebay_seller_bindings, channel_fulfillment_orders",
      "SELECT, INSERT, UPDATE ON channels_ebay_disconnect_records, channels_ebay_card_origins",
      "SELECT, INSERT, UPDATE, DELETE ON channels_ebay_account_deletion_leases",
    ],
    ...(auth && { auth }),
    ...(marketplace && { marketplace }),
    inventory: ["SELECT ON event_store_events"],
  },
  seed: async (urls) => {
    const none = undefined;
    const ebay = ebayPorts(settings);
    const { pools, runtime, close } = composeTypeScriptApi(urls, none, none, none, none, none, none, none, ebay);
    try {
      const db = pools.channels!;
      const { ebayConnection } = runtime.services.channels as ReturnType<typeof channelsModule.createServices>;
      // What this one allowed is over by the time a case asks.
      grant({ over: { tokens: { refresh_token_expires_in: 1 } } });
      await seedPlaces(pools.inventory!);
      for (const [name, kind] of Object.entries<Kind>(kinds)) {
        const account = accounts[kind.account ?? "owner"];
        const { authorizationUrl } = await ebayConnection!.start(account, true);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        const { connectionId } = await ebayConnection!.callback(account, state, name, contextOf(account));
        ids.set(name, connectionId);
        let its = kind;
        if (name === "misnamed") {
          const { rows } = await db.query<{ row_id: string }>(
            "SELECT row_id FROM channels_connection_credentials WHERE connection_id = $1",
            [connectionOf("resting")],
          );
          its = { ...kind, names: rows[0]!.row_id };
        }
        await settle(db, connectionId, its);
      }
      for (const name of ["full", "beside"] as const) await fill(db, name);
      await atLive(db, live.pending, false);
      await atLive(db, live.resting, true);
      const { callers, tokens } = await seedCallers(pools.auth!, pools.identity!);
      return { callers, secrets: [...tokens, ...Object.values(sellerTokens)] };
    } finally {
      await close();
    }
  },
};
