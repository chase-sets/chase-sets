import { describe, expect, it } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createEbayListingMatches, recordEbayLink } from "../../ebay-connection/api/listing-matches";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import type { Scan } from "../../ebay-connection/domain/listing-matches";
import { ebayVariation } from "../../ebay-connection/domain/sku";
import { context, fixture, owner } from "../../ebay-connection/tests/db-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { startEbayListingSales } from "../../ebay-orders/read-model/store";
import { createChannelListingCompositionRuntime } from "../../listing-composition/api/runtime";
import { CHANNEL_STOCK_ALLOCATION_BUFFER_POLICY_FALLBACK } from "../../listing-composition/domain/allocation";
import {
  createChannelCompositionProfileRegistry,
  deriveChannelListingId,
  deriveChannelSelectedOptionKey,
} from "../../listing-composition/domain/canonical";
import { buildChannelOwnedDesiredStateReactionHandlers } from "../../listing-composition/integrations/reactions";
import { buildChannelListingStateProjectionHandlers } from "../../listing-composition/read-model/state-projection";
import { createOutboundSyncRuntime } from "../../outbound-sync/api/runtime";
import { createChannelListingPublicationOutcomeRecorder } from "../../outbound-sync/integrations/listing-composition";
import { createChannelProviderRegistry } from "../../publication-port/api/registry";
import { createEbayNewListings } from "../api/new-listings";
import { createEbayPublicationRuntime } from "../api/runtime";
import { ebayCompositionProfiles, ebayOutboundBudgets } from "../domain/profile";
import { fakeEbay } from "./fake-ebay";

const f = fixture("refused_off_sale");
const refused = { status: 400, body: { errors: [{ errorId: 25002 }] } };

/** A call to eBay that stays open until the test ends it. */
function openCall() {
  let begin!: () => void;
  let end!: () => void;
  const begun = new Promise<void>((resolve) => (begin = resolve));
  const ended = new Promise<void>((resolve) => (end = resolve));
  const call = async (): Promise<never> => {
    begin();
    await ended;
    throw new TypeError("synthetic network failure");
  };
  return { begun, end, call };
}

/** A seller whose listing 123 is on sale here and on eBay with one unit, and an eBay that refuses to set it to zero. */
async function shop() {
  const db = f.db();
  await db.query(
    `TRUNCATE channels_channel_listing_links,channel_outbound_lanes,channels_inventory_item_facts,channels_inventory_hold_facts,
     channels_listing_publication_facts,channels_connection_facts,channels_connection_publication_settings CASCADE`,
  );
  const r = f.runtime();
  const { authorizationUrl } = await r.service.start(owner, true);
  const state = new URL(authorizationUrl).searchParams.get("state")!;
  const { connectionId } = await r.service.callback(owner, state, "synthetic-code", context());
  await createEbaySellerSetupRuntime({
    db,
    eventStore: r.eventStore,
    ebayConnection: r.service,
    read: setupRead,
    storageLocationAuthority: { resolve: async (location) => ({ ...location, revision: 1, status: "active" }) },
  }).select({ accountId: owner, connectionId }, choice(0), context());
  await db.query(
    `INSERT INTO channel_connections
     (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,projection_updated_at,last_stream_version)
     VALUES($1,$2,'ebay','sandbox','active','2026-12-22T00:00:00Z',now(),now(),1)`,
    [connectionId, owner],
  );
  await db.query("INSERT INTO channels_connection_facts VALUES($1,$2,'ebay','sandbox','active',now(),1)", [
    connectionId,
    owner,
  ]);
  await db.query(
    "INSERT INTO channels_connection_publication_settings VALUES($1,'','','','null'::jsonb,'[]'::jsonb,now(),1)",
    [connectionId],
  );
  await db.query(
    `INSERT INTO channels_inventory_item_facts
     (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
     VALUES ('item-a',$1,'printing','storage-1',1,now()-interval '1 day',1)`,
    [owner],
  );
  await db.query(
    `INSERT INTO channels_listing_publication_facts
     (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,selected_options,
      selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
     VALUES ('listing-a',$1,'item-a','printing','15.00','USD',1,'[]',$2,'active','Umbreon',now(),1)`,
    [owner, deriveChannelSelectedOptionKey([])],
  );
  const { rows: bindings } = await db.query<{ binding_id: string }>(
    "SELECT binding_id FROM channels_ebay_seller_bindings WHERE current_connection_id=$1",
    [connectionId],
  );
  const link = {
    connectionId,
    bindingId: bindings[0]!.binding_id,
    channelListingId: deriveChannelListingId(connectionId, "listing-a"),
    listingId: "listing-a",
    inventoryItemId: "item-a",
    externalListingId: "123",
    externalOfferId: "900",
    variation: ebayVariation("test"),
  };
  const scan: Scan = {
    connectionId,
    bindingId: link.bindingId,
    setupGeneration: 1,
    heldItems: [],
    heldProducts: [],
    unidentified: false,
    assigned: [{ ...link, managed: true }],
    dismissed: [],
    proof: "a".repeat(64),
    legacy: "complete",
  };
  await r.eventStore.appendToStream({
    streamId: "channels.ebay-listing-scan-" + link.bindingId,
    expectedVersion: "no_stream",
    context: context(),
    events: [{ eventType: "channels.ebay-listing-scan.completed", payload: scan }],
  });
  const yesterday = new Date(Date.now() - 86_400_000);
  await startEbayListingSales(
    db,
    { ...link, accountId: owner, countedFrom: yesterday, salesFrom: yesterday, soldBefore: 0 },
    new Date().toISOString(),
  );
  const ebay = fakeEbay({ quantity: 1 });
  const composition = createChannelListingCompositionRuntime({
    db,
    eventStore: r.eventStore,
    transactionalEventStore: r.eventStore,
    profiles: createChannelCompositionProfileRegistry(ebayCompositionProfiles),
  });
  const outboundSync = createOutboundSyncRuntime(
    {
      db,
      compiledProviderBudgets: ebayOutboundBudgets,
      recordOutcome: createChannelListingPublicationOutcomeRecorder(composition),
      readAdditionalOutboundHold: async () => ({ held: false, sources: [] }),
    },
    { assertDelistDirective: () => undefined },
  );
  const publication = createEbayPublicationRuntime({
    db,
    ebayConnection: r.service,
    listingComposition: composition,
    outboundSync,
    transport: ebay.transport,
  });
  const registry = createChannelProviderRegistry(publication.descriptors);
  const projection = buildChannelListingStateProjectionHandlers(db);
  const reaction = buildChannelOwnedDesiredStateReactionHandlers(composition, outboundSync);
  let followed = 0;
  /** The listing's new events reach the page and the outbound queue. */
  const follow = async () => {
    const events = await readCompleteStream(r.eventStore, {
      streamId: "channels.channel-listing-" + link.channelListingId,
    });
    for (const event of events.slice(followed)) {
      await projection[event.eventType]?.(toTransportEvent(event));
      await reaction[event.eventType]?.(toTransportEvent(event));
    }
    followed = events.length;
  };
  const send = async () => {
    await outboundSync.processNextInlineOperation({ registry, claimOwnerId: "worker" });
    await follow();
  };
  const target = { accountId: owner, connectionId };
  const s = {
    db,
    ebay,
    send,
    /** Starts a check of the seller's eBay listings, and gives its pass. */
    check: async (call: () => Promise<never>) => {
      const matches = createEbayListingMatches({
        db,
        eventStore: r.eventStore,
        ebayConnection: r.service,
        read: call,
        post: call,
      });
      await matches.listingMatches(target, { context: context(), value: { intent: "scan" } });
      return () => matches.processListingCheck();
    },
    /** Puts another card of the seller up for eBay, and gives the pass that lists it there. */
    list: async (call: () => Promise<never>) => {
      const { form, condition } = catalogSeedIds.dimensions;
      // New cards go up only after a finished check, which found no slab here.
      await db.query(
        `INSERT INTO channels_ebay_listing_checks (binding_id,account_id,connection_id,fence,state,result)
         VALUES ($1,$2,$3,'synthetic','complete','{"rows":[]}')`,
        [link.bindingId, owner, connectionId],
      );
      await db.query(
        `INSERT INTO channels_catalog_item_category_facts
         (catalog_item_id,category_id,assigned,updated_at,catalog_item_stream_version) VALUES ('printing',$1,true,now(),1)
         ON CONFLICT DO NOTHING`,
        [catalogSeedIds.categories.singles],
      );
      await db.query(
        `INSERT INTO channels_inventory_item_facts
         (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
         VALUES ('item-b',$1,'printing','storage-1',2,now(),1)`,
        [owner],
      );
      await db.query(
        `INSERT INTO channels_listing_publication_facts
         (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
          selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
         VALUES ('listing-b',$1,'item-b','printing','20.00','USD',2,$2,'near-mint','active','Espeon 1/99',now(),1)`,
        [
          owner,
          JSON.stringify([
            { dimensionId: form.dimensionId, optionId: form.optionIds.raw },
            { dimensionId: condition.dimensionId, optionId: condition.optionIds.nearMint },
          ]),
        ],
      );
      const listings = createEbayNewListings({
        db,
        eventStore: r.eventStore,
        ebayConnection: r.service,
        readHold: async () => ({ held: false, sources: [] }) as never,
        resolveBuffer: async () => CHANNEL_STOCK_ALLOCATION_BUFFER_POLICY_FALLBACK,
        readPhotos: async () => new Map([["listing-b", [{ url: "https://photos.example/listing-b.webp", side: null }]]]),
        transport: call,
      });
      await listings.newListings(target, { context: context(), value: { listings: "ready" } });
      return () => listings.processNewListings();
    },
    /** What Marketplace's and Inventory's events do to a listing: its facts change, then it is composed again. */
    change: async (sql: string) => {
      await db.query(sql);
      await composition.recordChannelListingDesiredState({ connectionId, listingId: "listing-a" }, context());
      await follow();
    },
    resume: () => publication.resumeListings(),
    lane: async () =>
      (await db.query<{ blocked_reason: string | null }>("SELECT blocked_reason FROM channel_outbound_lanes")).rows[0]
        ?.blocked_reason,
    pending: async () =>
      (await db.query("SELECT 1 FROM channel_outbound_operations WHERE status='pending'")).rows.length,
  };
  await recordEbayLink(r.eventStore, db, context(), link, false);
  await follow();
  await s.change("UPDATE channels_listing_publication_facts SET listing_stream_version=2");
  await send();
  expect((await db.query("SELECT publish_state FROM channels_channel_listing_links")).rows).toEqual([
    { publish_state: "published" },
  ]);
  ebay.fail("change", refused);
  return s;
}

const paused = "UPDATE channels_listing_publication_facts SET listing_status='paused',listing_stream_version=3";
const usedUp =
  "UPDATE channels_listing_publication_facts SET listing_status='paused',pause_reason='quantity-sold',quantity_cap=0,listing_stream_version=3";
const lastSold = "UPDATE channels_inventory_item_facts SET total_quantity=0,updated_at=now(),item_stream_version=2";
const lastHeld = "INSERT INTO channels_inventory_hold_facts VALUES('hold-a','item-a',1,'active',now(),1)";

describe("a listing eBay keeps up after refusing to take it off sale", () => {
  it.each([
    ["paused, and the last one sells", paused, lastSold, 1],
    ["paused, and the last one goes on hold", paused, lastHeld, 1],
    // What the channel should show was nothing already, so the sale asks for nothing new.
    ["its own quantity was used up, and the last other one sells", usedUp, lastSold, 0],
    ["its own quantity was used up, and the last other one goes on hold", usedUp, lastHeld, 0],
  ])("is ended in the next pass: %s", async (_, offSale, stockGone, asked) => {
    const s = await shop();
    await s.change(offSale);
    await s.send();
    expect(await s.lane()).toBe("validation");
    expect(s.ebay.offer.status).toBe("PUBLISHED");
    expect(await s.resume()).toBe(0);

    await s.change(stockGone);
    expect(await s.pending()).toBe(asked);
    expect(await s.resume()).toBe(1);
    await s.send();
    expect(s.ebay.offer.status).toBe("UNPUBLISHED");
    expect(await s.lane()).toBeNull();
    expect(await s.resume()).toBe(0);
  });

  it("is not tried again and again when eBay refuses to end it as well", async () => {
    const s = await shop();
    s.ebay.fail("end", refused);
    await s.change(usedUp);
    await s.send();
    await s.change(lastSold);
    expect(await s.resume()).toBe(1);
    await s.send();
    expect(await s.lane()).toBe("validation");
    expect(await s.resume()).toBe(1);
    await s.send();
    await s.db.query("UPDATE channels_inventory_item_facts SET updated_at=now()-interval '11 minutes'");
    expect(await s.resume()).toBe(0);
    await s.db.query("UPDATE channel_outbound_lanes SET blocked_at=now()-interval '7 hours'");
    expect(await s.resume()).toBe(1);
  });
});

describe("the job that sends changes, beside another eBay job of the same seller", () => {
  it.each(["check", "list"] as const)(
    "lowers a listing's quantity while eBay has yet to answer the other: %s",
    async (other) => {
      const s = await shop();
      s.ebay.fail("change", null);
      // A change that is made during a check waits for its end, so this one comes before.
      await s.change(lastSold);
      expect(await s.pending()).toBe(1);
      const open = openCall();
      const pass = await s[other](open.call);
      const running = pass();
      try {
        await Promise.race([
          open.begun,
          running.then(() => {
            throw new Error("The other job asked eBay nothing.");
          }),
        ]);
        await s.send();
        expect(s.ebay.offer).toMatchObject({ quantity: 0, price: "15.00" });
        expect(await s.pending()).toBe(0);
        expect(await s.lane()).toBeNull();
      } finally {
        open.end();
        await running;
      }
    },
  );
});
