import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import type { JsonObject } from "@chase-sets/primitives/json";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { withPgTransaction } from "@chase-sets/event-core-postgres";
import { createEbaySellerSetupRuntime } from "../api/setup-runtime";
import { createEbayListingMatches } from "../api/listing-matches";
import { claimCheck, interruptCheck, saveProgress } from "../read-model/listing-checks";
import { censusLimits } from "../domain/legacy-listings";
import { refusedCensus, reserveListingCensus } from "../read-model/listing-census-budget";
import { ebayPublicationScope, linkVersion, matchingStock } from "../read-model/listing-matches";
import {
  deriveChannelListingId,
  createChannelCompositionProfileRegistry,
} from "../../listing-composition/domain/canonical";
import { createChannelListingCompositionRuntime } from "../../listing-composition/api/runtime";
import { buildChannelOwnedDesiredStateReactionHandlers } from "../../listing-composition/integrations/reactions";
import { buildChannelListingStateProjectionHandlers } from "../../listing-composition/read-model/state-projection";
import { finishListingCheck, fixture, context, owner, signal } from "./db-support";
import { choice, grant, setupRead } from "./setup-fixtures";
import { listingSearchUrl, migrateUrl, type EbayPost } from "../api/legacy-discovery";
import { EbayAnswerRefused } from "../api/provider-answers";
import { createEbayPublicationRuntime } from "../../ebay-publication/api/runtime";
import { fakeEbay } from "../../ebay-publication/tests/fake-ebay";
import { createChannelProviderRegistry } from "../../publication-port/api/registry";

const f = fixture("listing_matches");
const censusPage = (listings: unknown[]) => ({
  status: 200,
  body: {
    data: {
      sellerListingSearch: {
        activeListings: listings.length
          ? {
              __typename: "SellerListings",
              listings,
              pagination: { nextCursor: null, totalElements: listings.length },
            }
          : { __typename: "SellerListings", listings: null, pagination: null },
      },
    },
  },
});
const legacyReference = (listingId: string) => ({
  listingId,
  listing: {
    __typename: "SingleSkuListing",
    listingId,
    marketplace: "EBAY_US",
    listingOnHoldPolicies: null,
    listingTerms: { listingFormat: "FIXED_PRICE", lotSize: null },
    sellerProduct: { title: "Seller Hub Dragonite", itemCondition: null },
    items: [
      {
        sku: "seller-hub-1",
        itemSellerProduct: { productIdentifiers: { ebayProduct: { productId: "567" } } },
        itemTerms: {
          availability: { quantityAvailable: 1 },
          pricingTerms: { fixedPrice: { original: { value: "15.00", currency: "USD" } } },
        },
      },
    ],
  },
});
// No listings made outside the Inventory API.
const post: EbayPost = async () => censusPage([]);
// Tests that scan repeatedly are not spaced by the census budget; its own test sets it.
const unlimited = {
  cooldownSeconds: 0,
  sellerChecksPerDay: 10000,
  appCallsPerDay: 1000000,
  callsPerCheck: 33,
  windowSeconds: 86400,
};

/** A connected seller with a setup and one copy of the printing eBay calls ePID 567. */
async function sellerWithStock() {
  const db = f.db();
  const r = f.runtime();
  const authorization = await r.service.start(owner, true);
  const state = new URL(authorization.authorizationUrl).searchParams.get("state")!;
  const { connectionId } = await r.service.callback(owner, state, "synthetic-code", context());
  const target = { accountId: owner, connectionId };
  const setup = createEbaySellerSetupRuntime({
    db,
    eventStore: r.eventStore,
    ebayConnection: r.service,
    read: setupRead,
    storageLocationAuthority: {
      resolve: async ({ accountId, storageLocationId }) => ({
        accountId,
        storageLocationId,
        revision: 1,
        status: "active",
      }),
    },
  });
  await setup.select(target, choice(0), context());
  // The listing names ePID 567: a move needs that exact printing in stock, in the listed quantity.
  // The facts may remain from an earlier test in this file; the condition mapping is per connection.
  const options = JSON.stringify([{ dimensionId: "condition", optionId: "nm" }]);
  await db.query(
    `INSERT INTO channels_inventory_item_facts
    (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
    VALUES ('item-a',$1,'printing','storage-1',1,now(),1) ON CONFLICT DO NOTHING`,
    [owner],
  );
  await db.query(
    `INSERT INTO channels_listing_publication_facts
    (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
    VALUES ('listing-a',$1,'item-a','printing',1,$2,'condition:nm','active','Dragonite',now(),1)
    ON CONFLICT DO NOTHING`,
    [owner, options],
  );
  await db.query(
    `INSERT INTO channels_external_product_reference_facts
    (provider_key,external_key,catalog_item_id,selected_options,selected_option_key,link_state,updated_at,reference_stream_version)
    VALUES ('ebay','567','printing',$1,'condition:nm','linked',now(),1) ON CONFLICT DO NOTHING`,
    [options],
  );
  await db.query(
    `INSERT INTO channels_channel_mappings
    (connection_id,dimension,source_key,target_key,confidence_tier,review_status,provenance,evidence,updated_at,last_stream_version)
    VALUES ($1,'condition','selected-option:condition:nm','LIKE_NEW','manual','accepted','operator','{}',now(),1)`,
    [connectionId],
  );
  return { db, r, connectionId, target };
}

describe("committed existing offer links", () => {
  it("checks ownership and activation, serializes repeats before projection, and never publishes or creates stock", async () => {
    const db = f.db();
    const r = f.runtime();
    const authorization = await r.service.start(owner, true);
    const state = new URL(authorization.authorizationUrl).searchParams.get("state")!;
    const { connectionId } = await r.service.callback(owner, state, "synthetic-code", context());
    const target = { accountId: owner, connectionId };
    const setup = createEbaySellerSetupRuntime({
      db,
      eventStore: r.eventStore,
      ebayConnection: r.service,
      read: setupRead,
      censusLimits: unlimited,
      storageLocationAuthority: {
        resolve: async ({ accountId, storageLocationId }) => ({
          accountId,
          storageLocationId,
          revision: 1,
          status: "active",
        }),
      },
    });
    let empty = false;
    const read = vi.fn(async (url: string) =>
      empty
        ? { total: 0 }
        : url.includes("inventory_item")
          ? {
              total: 1,
              inventoryItems: [{ sku: "test", product: { epid: "567", title: "Dragonite" }, condition: "USED_GOOD" }],
            }
          : {
              total: 1,
              offers: [
                {
                  sku: "test",
                  offerId: "900",
                  listing: { listingId: "123", listingStatus: "ACTIVE" },
                  status: "PUBLISHED",
                  availableQuantity: 1,
                  pricingSummary: { price: { currency: "USD", value: "15.00" } },
                  format: "FIXED_PRICE",
                  marketplaceId: "EBAY_US",
                  merchantLocationKey: "warehouse-1",
                },
              ],
            },
    );
    const jobs = createEbayListingMatches({
      db,
      censusLimits: unlimited,
      eventStore: r.eventStore,
      ebayConnection: r.service,
      read,
      post,
    });
    const matches = async (...args: Parameters<typeof jobs.listingMatches>) => {
      const response = await jobs.listingMatches(...args);
      if (!args[1]) return response;
      expect(response).toMatchObject({ state: "checking" });
      expect(await jobs.processListingCheck()).toBe(1);
      return jobs.listingMatches(args[0]);
    };
    const command = { context: context(), value: { intent: "scan" } };
    await expect(matches(target, command)).rejects.toThrow();
    await setup.select(target, choice(0), context());
    await expect(matches({ ...target, accountId: "acc_other" })).rejects.toThrow();
    await expect(matches(target)).resolves.toMatchObject({ summary: true, held: true });
    expect(read).not.toHaveBeenCalled();

    const options = JSON.stringify([{ dimensionId: "condition", optionId: "nm" }]);
    await db.query(
      `INSERT INTO channels_inventory_item_facts
      (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
      VALUES ('item-a',$1,'printing','storage-1',1,now(),1)`,
      [owner],
    );
    await db.query(
      `INSERT INTO channels_listing_publication_facts
      (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
      VALUES ('listing-a',$1,'item-a','printing',1,$2,'condition:nm','active','Dragonite',now(),1)`,
      [owner, options],
    );
    await db.query(
      `INSERT INTO channels_external_product_reference_facts
      (provider_key,external_key,catalog_item_id,selected_options,selected_option_key,link_state,updated_at,reference_stream_version)
      VALUES ('ebay','567','printing',$1,'condition:nm','linked',now(),1)`,
      [options],
    );
    await db.query(
      `INSERT INTO channels_listing_publication_facts
       (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
       VALUES ('listing-b',$1,'item-b','other',1,$2,'condition:nm','active','Pikachu',now(),1)`,
      [owner, options],
    );
    const scope = (listingId: string) => ebayPublicationScope(db, owner, connectionId, listingId);
    expect(await scope("listing-b")).toBe("stale");
    const queued = await Promise.all([jobs.listingMatches(target, command), jobs.listingMatches(target, command)]);
    expect(queued).toEqual(Array(2).fill({ state: "checking", checked: 0, total: null }));
    expect(await jobs.listingMatches(target)).toEqual(queued[0]);
    expect(read).not.toHaveBeenCalled();
    const expired = (await claimCheck(db))!;
    expect(await jobs.processListingCheck()).toBe(0);
    await db.query("UPDATE channels_ebay_listing_checks SET due_at=now()+interval '20 seconds' WHERE lease_id=$1", [
      expired.lease,
    ]);
    await saveProgress(db, expired, { census: "old", checked: 4, total: 5, offers: [] });
    expect(await jobs.listingMatches(target, command)).toEqual({ state: "checking", checked: 4, total: 5 });
    expect(
      (
        await db.query(
          "SELECT 1 FROM channels_ebay_listing_checks WHERE lease_id=$1 AND due_at>now()+interval '30 seconds'",
          [expired.lease],
        )
      ).rows,
    ).toHaveLength(1);
    await db.query("UPDATE channels_ebay_listing_checks SET due_at=now() WHERE lease_id=$1", [expired.lease]);
    expect(await interruptCheck(db, expired, "generation-conflict")).toBe(false);
    const reclaimed = (await claimCheck(db))!;
    expect(await interruptCheck(db, expired, "generation-conflict")).toBe(false);
    expect(await jobs.listingMatches(target)).toEqual({ state: "checking", checked: 4, total: 5 });
    await db.query("UPDATE channels_ebay_listing_checks SET due_at=now() WHERE lease_id=$1", [reclaimed.lease]);
    expect(await jobs.processListingCheck()).toBe(1);
    await expect(saveProgress(db, expired, { census: "old", checked: 0, total: 0, offers: [] })).rejects.toThrow(
      "generation-conflict",
    );
    expect(await jobs.listingMatches(target)).toMatchObject({ untouched: 1, linked: 0 });
    expect(await scope("listing-a")).toBe("stale");
    expect(await scope("listing-b")).toBe("current");
    expect(await ebayPublicationScope(db, owner, "other-connection", "listing-b")).toBe("stale");
    await db.query(
      `INSERT INTO channels_channel_mappings
      (connection_id,dimension,source_key,target_key,confidence_tier,review_status,provenance,evidence,updated_at,last_stream_version)
      VALUES ($1,'condition','selected-option:condition:nm','USED_GOOD','manual','accepted','operator','{}',now(),1)`,
      [connectionId],
    );
    const streamId = "channels.channel-listing-" + deriveChannelListingId(connectionId, "listing-a");
    const first = await matches(target, command);
    expect(first).toMatchObject({ linked: 1, pending: 1 });
    // The review compares eBay's price with the one this connection would publish.
    await db.query(
      "UPDATE channels_listing_publication_facts SET price_amount='13.64',price_currency_code='USD' WHERE listing_id='listing-a'",
    );
    await db.query(
      `INSERT INTO channels_connection_publication_settings
       (connection_id,title_prefix,title_suffix,description_footer,category_allowlist,excluded_listing_ids,updated_at,last_stream_version)
       VALUES ($1,'','','','null','[]',now(),1)`,
      [connectionId],
    );
    for (const [increase, prices, priceUsd] of [
      [null, null, "13.64"],
      [10, null, "15.00"],
      [10, { reference: "tcgplayer", tcgplayer: "16.00", ebay: "16.33" }, "16.33"],
      [null, null, "13.64"],
    ] as const) {
      await db.query(
        "UPDATE channels_listing_publication_facts SET channel_prices=$1::jsonb WHERE listing_id='listing-a'",
        [prices && JSON.stringify(prices)],
      );
      await db.query(
        "UPDATE channels_connection_publication_settings SET price_increase_percent=$2 WHERE connection_id=$1",
        [connectionId, increase],
      );
      expect(
        await matchingStock(
          db,
          owner,
          {
            connectionId,
            setupGeneration: 1,
            policies: [],
            locationPairs: [
              { merchantLocationKey: "warehouse-1", storageLocationId: "storage-1", materialFingerprint: "" },
            ],
          },
          [{ product: "567", variation: "", certificate: null }],
        ),
      ).toMatchObject([{ listingId: "listing-a", priceUsd }]);
    }
    await db.query("DELETE FROM channels_connection_publication_settings WHERE connection_id=$1", [connectionId]);
    await db.query(
      "UPDATE channels_listing_publication_facts SET price_amount=NULL,price_currency_code=NULL WHERE listing_id='listing-a'",
    );
    expect(await scope("listing-a")).toBe("stale");
    expect(await readCompleteStream(r.eventStore, { streamId })).toHaveLength(0);
    const readCount = read.mock.calls.length;
    expect(await matches(target)).toEqual(first);
    expect(read.mock.calls.length).toBe(readCount);
    if (!("proof" in first)) throw new Error("expected preview");
    const manage = { context: context(), value: { intent: "manage", proof: first.proof, choices: [] } };
    const finished = async () =>
      (
        await db.query<{ stream_id: string }>(
          "SELECT stream_id FROM event_store_events WHERE event_type='channels.ebay-listing-check.finished' AND payload->>'connectionId'=$1 ORDER BY global_position",
          [connectionId],
        )
      ).rows;
    await jobs.listingMatches(target, command);
    await expect(jobs.listingMatches(target, manage)).rejects.toThrow("generation-conflict");
    expect(await scope("listing-b")).toBe("stale");
    await jobs.processListingCheck();
    expect(await scope("listing-b")).toBe("current");
    const completion = await finished();
    expect(completion).toHaveLength(1);
    const event = (await readCompleteStream(r.eventStore, { streamId: completion[0]!.stream_id }))[0]!;
    const handlers = buildChannelOwnedDesiredStateReactionHandlers(
      createChannelListingCompositionRuntime({
        db,
        eventStore: r.eventStore,
        profiles: createChannelCompositionProfileRegistry(),
      }),
      { enqueueDesiredState: async () => null },
    );
    await handlers[event.eventType]!(toTransportEvent(event));
    expect(
      (
        await db.query(
          "SELECT payload FROM event_store_events WHERE event_type='channels.channel-listing-reconciliation.run-enqueued'",
        )
      ).rows,
    ).toContainEqual({
      payload: expect.objectContaining({ connectionId, scope: "connection", scopeKey: connectionId }),
    });
    await jobs.listingMatches(target, manage);
    await db.query("UPDATE channels_inventory_item_facts SET item_stream_version=2 WHERE item_id='item-a'");
    await jobs.processListingCheck();
    expect(await jobs.listingMatches(target)).toMatchObject({
      state: "failed",
      confirmationFailed: true,
      reason: "generation-conflict",
    });
    expect(await scope("listing-b")).toBe("current");
    expect(await scope("listing-a")).toBe("stale");
    expect(await finished()).toHaveLength(2);
    expect(await readCompleteStream(r.eventStore, { streamId })).toHaveLength(0);
    await db.query("UPDATE channels_inventory_item_facts SET item_stream_version=1 WHERE item_id='item-a'");
    const saleLinks = async () =>
      (
        await db.query<{ counted_from: Date; sales_from: Date; ended_at: Date | null }>(
          `SELECT external_listing_id,listing_id,inventory_item_id,counted_from,sales_from,ended_at
           FROM channels_ebay_sale_links WHERE connection_id=$1`,
          [connectionId],
        )
      ).rows;
    expect(await saleLinks()).toEqual([]);
    await matches(target, manage);
    // From here on eBay orders for this listing leave the stock the seller just confirmed.
    const sales = await saleLinks();
    expect(sales).toEqual([
      expect.objectContaining({
        external_listing_id: "123",
        listing_id: "listing-a",
        inventory_item_id: "item-a",
        ended_at: null,
      }),
    ]);
    expect(sales[0]!.counted_from.getTime()).toBeLessThanOrEqual(sales[0]!.sales_from.getTime());
    await expect(linkVersion(db, streamId)).rejects.toThrow("generation-conflict");
    expect(await scope("listing-a")).toBe("current");
    const binding = (
      await db.query<{ binding_id: string }>(
        "SELECT binding_id FROM channels_ebay_seller_bindings WHERE current_connection_id=$1",
        [connectionId],
      )
    ).rows[0]!;
    const scanStream = "channels.ebay-listing-scan-" + binding.binding_id;
    const history = await readCompleteStream(r.eventStore, { streamId: scanStream });
    expect(history).toHaveLength(3);
    const original = history[2]!.payload;
    let version = 3;
    const append = async (change: JsonObject) => {
      await r.history.appendToStream({
        streamId: scanStream,
        expectedVersion: version++,
        context: context(),
        events: [{ eventType: "channels.ebay-listing-scan.completed", payload: { ...original, ...change } }],
      });
    };
    for (const change of [
      { heldItems: ["item-a"] },
      { bindingId: "other" },
      { setupGeneration: 99 },
      { assigned: [{ inventoryItemId: "item-a", listingId: "sibling", connectionId, managed: true }] },
      { assigned: [{ inventoryItemId: "item-a", listingId: "listing-a", connectionId: "other", managed: true }] },
      { assigned: [{ inventoryItemId: "item-a", listingId: "listing-a", connectionId, managed: false }] },
    ]) {
      await append(change);
      expect(await scope("listing-a"), JSON.stringify(change)).toBe("stale");
    }
    await append({ unidentified: true });
    expect(await jobs.listingMatches(target)).toMatchObject({ summary: true, held: true });
    expect(await jobs.listingMatches(target)).not.toHaveProperty("proof");
    expect(await scope("listing-b")).toBe("stale");
    expect(await scope("listing-a")).toBe("current");
    await append({});
    expect(await scope("listing-b")).toBe("current");
    // Until the census of listings made outside the Inventory API is complete,
    // including on scans committed before it existed, only managed stock publishes.
    for (const legacy of ["needs-access", "unreadable", "deferred", null]) {
      await append({ legacy });
      expect(await scope("listing-b"), String(legacy)).toBe("stale");
      expect(await scope("listing-a")).toBe("current");
    }
    await append({});
    expect(await scope("listing-b")).toBe("current");
    const connectionStream = "channels.connection-" + connectionId;
    const versionBefore = (await readCompleteStream(r.eventStore, { streamId: connectionStream })).length;
    for (const move of [
      () => append({}),
      () =>
        r.history.appendToStream({
          streamId: connectionStream,
          expectedVersion: versionBefore,
          context: context(),
          events: [
            { eventType: "channels.connection.paused", payload: { connectionId } },
            { eventType: "channels.connection.resumed", payload: { connectionId } },
          ],
        }),
    ]) {
      const moved = createEbayListingMatches({
        db,
        censusLimits: unlimited,
        eventStore: r.eventStore,
        ebayConnection: r.service,
        post,
        read: async (url) => {
          if (url.includes("inventory_item")) await move();
          return { total: 0 };
        },
      });
      await moved.listingMatches(target, command);
      expect(await moved.processListingCheck()).toBe(1);
      expect(await scope("listing-a")).toBe("stale");
      expect(
        (
          await db.query(
            "SELECT result->>'reason' AS reason FROM channels_ebay_listing_checks WHERE connection_id=$1",
            [connectionId],
          )
        ).rows[0],
      ).toEqual({ reason: "generation-conflict" });
      expect(await readCompleteStream(r.eventStore, { streamId })).toHaveLength(1);
    }
    const attempts = await Promise.all([jobs.listingMatches(target, command), jobs.listingMatches(target, command)]);
    expect(attempts[0]).toEqual(attempts[1]);
    expect(await Promise.all([jobs.processListingCheck(), jobs.processListingCheck()]).then((a) => a.sort())).toEqual([
      0, 1,
    ]);
    const events = await readCompleteStream(r.eventStore, { streamId });
    expect(events).toHaveLength(1);
    expect(events[0]!.eventType).toBe("channels.channel-listing.existing-managed");
    // Checking again does not move the moment sales count from.
    expect(await saleLinks()).toEqual(sales);
    const apply = buildChannelListingStateProjectionHandlers(db)[events[0]!.eventType]!;
    await apply(toTransportEvent(events[0]!));
    expect(
      (
        await db.query(
          "SELECT external_listing_id,external_offer_id,publish_state FROM channels_channel_listing_links WHERE connection_id=$1",
          [connectionId],
        )
      ).rows,
    ).toEqual([{ external_listing_id: "123", external_offer_id: "900", publish_state: "blocked" }]);
    expect(
      (await db.query("SELECT 1 FROM channel_outbound_operations WHERE connection_id=$1", [connectionId])).rows,
    ).toEqual([]);
    expect(
      (await db.query("SELECT item_id,total_quantity FROM channels_inventory_item_facts WHERE account_id=$1", [owner]))
        .rows,
    ).toEqual([{ item_id: "item-a", total_quantity: 1 }]);
    const drift = createEbayListingMatches({
      db,
      censusLimits: unlimited,
      eventStore: r.eventStore,
      ebayConnection: r.service,
      post,
      read: async (url) => (url.includes("inventory_item") ? { total: 0 } : read(url)),
    });
    await drift.listingMatches(target, command);
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(await drift.processListingCheck()).toBe(1);
      expect(await scope("listing-a")).toBe("stale");
      expect(await readCompleteStream(r.eventStore, { streamId })).toHaveLength(1);
      await db.query("UPDATE channels_ebay_listing_checks SET due_at=now() WHERE connection_id=$1", [connectionId]);
    }
    expect(await drift.listingMatches(target)).toMatchObject({
      state: "failed",
      reason: "incomplete",
      confirmationFailed: false,
    });
    await expect(
      drift.listingMatches(target, {
        context: context(),
        value: { intent: "review", proof: original.proof, choices: [] },
      }),
    ).rejects.toThrow("generation-conflict");
    empty = true;
    expect(await matches(target, command)).toMatchObject({ linked: 0, held: false });
    expect(read.mock.calls.at(-1)![0]).toMatch(/offer\?sku=test&limit=100&offset=0$/u);
    expect(await scope("listing-a")).toBe("current");
    const after = await readCompleteStream(r.eventStore, { streamId });
    expect(after[1]!.eventType).toBe("channels.channel-listing.existing-ended");
    expect(await saleLinks()).toEqual([{ ...sales[0]!, ended_at: expect.any(Date) }]);
    expect(await linkVersion(db, streamId)).toBe(2);
    const duringRead = createEbayListingMatches({
      db,
      censusLimits: unlimited,
      eventStore: r.eventStore,
      ebayConnection: r.service,
      post,
      read: async () => {
        // This write requires the same binding and connection locks. Discovery
        // must release them before HTTP, then refuse the out-of-date result.
        await setup.select(target, choice(1), context());
        return { total: 0 };
      },
    });
    await duringRead.listingMatches(target, command);
    expect(await duringRead.processListingCheck()).toBe(1);
    // The save started the check of the new setup, which the old one neither ends nor marks failed.
    expect(await duringRead.listingMatches(target)).toEqual({ state: "checking", checked: 0, total: null });
    expect(await scope("listing-a")).toBe("stale");

    await jobs.listingMatches(target, command);
    const overdue = (await claimCheck(db))!;
    expect(overdue.remainingMs).toBeGreaterThan(14 * 60_000);
    expect(overdue.remainingMs).toBeLessThanOrEqual(15 * 60_000);
    await db.query("UPDATE channels_ebay_listing_checks SET deadline_at=now(),due_at=now() WHERE lease_id=$1", [
      overdue.lease,
    ]);
    read.mockClear();
    await jobs.processListingCheck();
    expect(read).not.toHaveBeenCalled();
    expect(await jobs.listingMatches(target)).toMatchObject({ state: "failed", reason: "check-timeout" });

    await jobs.listingMatches(target, command);
    for (let pass = 0; pass < 3; pass++) {
      const job = (await claimCheck(db))!;
      const census = "changed-" + pass;
      await saveProgress(db, job, { census, checked: 0, total: 5, offers: [] });
      expect(
        (
          await db.query<{ restarts: number }>(
            "SELECT restarts FROM channels_ebay_listing_checks WHERE binding_id=$1",
            [job.bindingId],
          )
        ).rows[0]!.restarts,
      ).toBe(pass);
      await saveProgress(db, job, { census, checked: 4, total: 5, offers: [] });
      expect(await interruptCheck(db, job, "incomplete")).toBe(false);
      await db.query("UPDATE channels_ebay_listing_checks SET due_at=now() WHERE connection_id=$1", [connectionId]);
    }
    await jobs.processListingCheck();
    expect(await jobs.listingMatches(target)).toMatchObject({ state: "failed", reason: "inventory-changing" });
    expect(await jobs.processListingCheck()).toBe(0);

    await db.query(
      "UPDATE channels_ebay_seller_bindings SET capabilities=capabilities-'inventoryPublication' WHERE current_connection_id=$1",
      [connectionId],
    );
    const beforeReadOnly = await finished();
    expect(await matches(target, command)).toMatchObject({ needsAccess: true });
    expect(await finished()).toHaveLength(beforeReadOnly.length + 1);

    await db.query(
      "UPDATE channels_ebay_seller_bindings SET capabilities=capabilities || '[\"inventoryPublication\"]'::jsonb WHERE current_connection_id=$1",
      [connectionId],
    );
    await jobs.listingMatches(target, command);
    const sameCensus = (await claimCheck(db))!;
    await saveProgress(db, sameCensus, { census: "same", checked: 4, total: 5, offers: [] });
    expect(await interruptCheck(db, sameCensus, "incomplete")).toBe(false);
    await db.query("UPDATE channels_ebay_listing_checks SET due_at=now() WHERE binding_id=$1", [sameCensus.bindingId]);
    const resumed = (await claimCheck(db))!;
    expect(resumed.restarts).toBe(0);
    await expect(
      saveProgress(db, resumed, { census: "same", checked: 5, total: 5, offers: [] }),
    ).resolves.toBeUndefined();
    expect(await jobs.listingMatches(target)).toEqual({ state: "checking", checked: 5, total: 5 });
    expect(
      (
        await db.query<{ restarts: number }>("SELECT restarts FROM channels_ebay_listing_checks WHERE binding_id=$1", [
          resumed.bindingId,
        ])
      ).rows[0]!.restarts,
    ).toBe(0);
  });

  it("reads listings made outside the Inventory API, moves a confirmed choice once and records the move", async () => {
    const { db, r, connectionId, target } = await sellerWithStock();
    let failMove = false;
    const provider = vi.fn<EbayPost>(async (url) => {
      if (url === listingSearchUrl(grant())) return censusPage([legacyReference("legacy-1")]);
      if (failMove) throw new Error("socket closed");
      return {
        status: 200,
        body: {
          responses: [
            {
              listingId: "legacy-1",
              marketplaceId: "EBAY_US",
              statusCode: 200,
              inventoryItems: [{ sku: "seller-hub-1", offerId: "offer-1" }],
            },
          ],
        },
      };
    });
    const create = (censusLimits: typeof unlimited) =>
      createEbayListingMatches({
        db,
        censusLimits,
        eventStore: r.eventStore,
        ebayConnection: r.service,
        read: async () => ({ total: 0 }),
        post: provider,
      });
    const jobs = create(unlimited);
    const run = async (value: unknown) => {
      await jobs.listingMatches(target, { context: context(), value });
      expect(await finishListingCheck(db, jobs)).toBeGreaterThan(0);
      return jobs.listingMatches(target);
    };
    const moves = () => provider.mock.calls.filter(([url]) => url === migrateUrl(grant())).length;
    const first = await run({ intent: "scan" });
    expect(first).toMatchObject({ held: true, legacy: { census: "complete", adoptable: 1 }, moveRefused: null });
    // Census pages beside an empty inventory census are progress, not restarts.
    expect(
      (await db.query("SELECT restarts FROM channels_ebay_listing_checks WHERE connection_id=$1", [connectionId])).rows,
    ).toEqual([{ restarts: 0 }]);
    expect(moves()).toBe(0);
    if (!("legacy" in first)) throw new Error("expected a screen");
    const key = first.legacy.rows[0]!.adoptKey!;
    await expect(
      jobs.listingMatches(target, {
        context: context(),
        value: { intent: "adopt", proof: first.proof, choices: [key], confirm: false },
      }),
    ).rejects.toThrow("move-unconfirmed");
    // With the day's checks used, the screen says from when a move is accepted, and so does a refused one.
    await db.query(
      `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls,used,reserved_at)
       SELECT gen_random_uuid(),binding_id,'scan',20,20,now()-interval '23 hours'
       FROM channels_ebay_seller_bindings,generate_series(1,2) WHERE current_connection_id=$1`,
      [connectionId],
    );
    const used = create({ ...unlimited, sellerChecksPerDay: 3 });
    const shown = await used.listingMatches(target);
    expect(shown).toMatchObject({ proof: first.proof, moveRefused: { reason: "seller-daily" } });
    const { at } = Reflect.get(shown, "moveRefused") as { at: string };
    expect(Date.parse(at) - Date.now()).toBeGreaterThan(3_500_000);
    expect(Date.parse(at) - Date.now()).toBeLessThan(3_700_000);
    const adopt = { intent: "adopt", proof: first.proof, choices: [key], confirm: true };
    expect(await used.listingMatches(target, { context: context(), value: adopt })).toMatchObject({
      proof: first.proof,
      deferred: "seller-daily",
      deferredAt: at,
      managementAvailable: false,
      moveRefused: { reason: "seller-daily", at },
    });
    expect(await jobs.processListingCheck()).toBe(0);
    expect(moves()).toBe(0);
    await db.query("DELETE FROM channels_ebay_listing_census_reservations WHERE calls=20");
    const moved = await run(adopt);
    expect(moved).toMatchObject({ adoption: { moved: 1, refused: [] } });
    expect(moves()).toBe(1);
    const binding = (
      await db.query<{ binding_id: string }>(
        "SELECT binding_id FROM channels_ebay_seller_bindings WHERE current_connection_id=$1",
        [connectionId],
      )
    ).rows[0]!;
    const history = await readCompleteStream(r.eventStore, {
      streamId: "channels.ebay-listing-scan-" + binding.binding_id,
    });
    expect(history.map((event) => event.payload)).toEqual([
      expect.objectContaining({ legacy: "complete", heldItems: ["item-a"], heldProducts: [] }),
      expect.objectContaining({ legacy: "complete", adopted: ["legacy-1"] }),
      // eBay was read again after the move.
      expect.objectContaining({ legacy: "complete", adopted: ["legacy-1"] }),
    ]);
    const rescanned = await run({ intent: "scan" });
    if (!("legacy" in rescanned)) throw new Error("expected a screen");
    failMove = true;
    expect(
      await run({
        intent: "adopt",
        proof: rescanned.proof,
        choices: [rescanned.legacy.rows[0]!.adoptKey!],
        confirm: true,
      }),
    ).toMatchObject({
      // eBay did not answer, and may still be moving it: this list doesn't offer it again.
      adoption: { moved: 0, refused: [], left: [], unclear: [{ title: "Seller Hub Dragonite" }] },
      legacy: { adoptable: 0, rows: [{ blocker: "move-open", adoptKey: null }] },
    });
    // An uncertain move is never repeated by the job.
    expect(moves()).toBe(2);
    expect(await jobs.processListingCheck()).toBe(0);
  });
  it.each([
    ["an answer Chase Sets could not read", async () => ({ status: 200, body: { unexpected: true } })],
    [
      "an error beside the listing",
      async () => ({ status: 207, body: { responses: [{ listingId: "legacy-1", statusCode: 500 }] } }),
    ],
    ["a worker that stopped before eBay answered", null],
  ])("links a listing eBay did move after %s", async (_, answer) => {
    const { db, r, connectionId, target } = await sellerWithStock();
    const asked = signal();
    // What eBay holds after the move: the item first, its offer later, at a location eBay made itself.
    let offer: "none" | "missing" | "listed" = "none";
    const read = vi.fn(async (url: string) => {
      if (offer === "none") return { total: 0 };
      if (url.includes("/inventory_item"))
        return {
          total: 1,
          size: 1,
          inventoryItems: [
            { sku: "seller-hub-1", product: { epid: "567", title: "Dragonite" }, condition: "LIKE_NEW" },
          ],
        };
      if (offer === "missing") throw new EbayAnswerRefused("provider-unavailable", 404, [25713]);
      return {
        total: 1,
        size: 1,
        offers: [
          {
            sku: "seller-hub-1",
            offerId: "offer-1",
            listing: { listingId: "legacy-1", listingStatus: "ACTIVE" },
            status: "PUBLISHED",
            availableQuantity: 1,
            pricingSummary: { price: { currency: "USD", value: "15.00" } },
            format: "FIXED_PRICE",
            marketplaceId: "EBAY_US",
            merchantLocationKey: "made-by-ebay",
          },
        ],
      };
    });
    const provider = vi.fn<EbayPost>(async (url) => {
      if (url === listingSearchUrl(grant())) return censusPage([legacyReference("legacy-1")]);
      asked.resolve();
      return answer ? answer() : new Promise(() => {});
    });
    const jobs = createEbayListingMatches({
      db,
      censusLimits: unlimited,
      eventStore: r.eventStore,
      ebayConnection: r.service,
      read,
      post: provider,
    });
    const moves = () => provider.mock.calls.filter(([url]) => url === migrateUrl(grant())).length;
    const scan = async () => {
      await jobs.listingMatches(target, { context: context(), value: { intent: "scan" } });
      expect(await jobs.processListingCheck()).toBe(1);
      return jobs.listingMatches(target);
    };
    const first = await scan();
    if (!("legacy" in first)) throw new Error("expected a screen");
    await jobs.listingMatches(target, {
      context: context(),
      value: { intent: "adopt", proof: first.proof, choices: [first.legacy.rows[0]!.adoptKey!], confirm: true },
    });
    expect(await jobs.processListingCheck()).toBe(1);
    if (answer) expect(await jobs.processListingCheck()).toBe(1);
    else {
      void jobs.processListingCheck();
      await asked.promise;
      expect(await jobs.listingMatches(target)).toMatchObject({ state: "checking", moving: { done: 0, of: 1 } });
      await db.query("UPDATE channels_ebay_listing_checks SET due_at=now() WHERE connection_id=$1", [connectionId]);
      // The next worker takes the check over and does not ask eBay a second time.
      expect(await jobs.processListingCheck()).toBe(1);
    }
    // eBay shows nothing of the move yet when it is read again.
    expect(await finishListingCheck(db, jobs)).toBeGreaterThan(0);
    expect(moves()).toBe(1);
    expect(await jobs.listingMatches(target)).toMatchObject({
      adoption: { moved: 0, refused: [], left: [], unclear: [{ title: "Seller Hub Dragonite" }] },
      legacy: { adoptable: 0, rows: [{ blocker: "move-open" }] },
    });

    // eBay has the item but answers that it has no offer: the check completes and the copy stays held.
    offer = "missing";
    expect(await scan()).toMatchObject({ found: 0, linked: 0, held: true, legacy: { census: "complete" } });

    offer = "listed";
    expect(await scan()).toMatchObject({ found: 1, linked: 1, pending: 1, legacy: { rows: [] } });
    expect(moves()).toBe(1);
  });
  describe("a move of many listings", () => {
    /** A seller with `count` cards made in Seller Hub, each in stock here under its custom label. */
    async function sellerWithListings(count: number) {
      const seller = await sellerWithStock();
      const { db, r, connectionId, target } = seller;
      const ids = Array.from({ length: count }, (_, n) => String(1001 + n));
      await db.query(
        `INSERT INTO channels_inventory_item_facts
         (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
         SELECT 'card'||id,$1,'printing-'||id,'storage-1',1,now(),1 FROM unnest($2::text[]) id ON CONFLICT DO NOTHING`,
        [owner, ids],
      );
      await db.query(
        `INSERT INTO channels_listing_publication_facts
         (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
         SELECT 'listing-'||id,$1,'card'||id,'printing-'||id,1,'[{"dimensionId":"condition","optionId":"nm"}]','condition:nm','active','Card '||id,now(),1
         FROM unnest($2::text[]) id ON CONFLICT DO NOTHING`,
        [owner, ids],
      );
      const moved = new Set<string>();
      // Moved, but not in the Inventory API's answers yet.
      const hidden = new Set<string>();
      // Not in the search of listings of every origin either.
      const gone = new Set<string>();
      const requests: string[][] = [];
      const ebay = {
        moved,
        hidden,
        gone,
        requests,
        /** What eBay does with the n-th request, counted from 1. It moves every listing and says so unless told. */
        answer: async (_: number, listings: string[]): Promise<{ status: number; body: unknown }> => ({
          status: 200,
          body: { responses: listings.map(done) },
        }),
        read: async (): Promise<void> => undefined,
      };
      function done(listingId: string) {
        moved.add(listingId);
        return { listingId, statusCode: 200, inventoryItems: [{ sku: "card" + listingId, offerId: "9" + listingId }] };
      }
      const searched = (id: string) => {
        const reference = legacyReference(id);
        reference.listing.sellerProduct.title = "Card " + id;
        reference.listing.items[0]!.sku = "card" + id;
        Reflect.set(reference.listing.items[0]!.itemSellerProduct.productIdentifiers, "ebayProduct", null);
        return reference;
      };
      const post = vi.fn<EbayPost>(async (url, _token, body) => {
        if (url === listingSearchUrl(grant()))
          return censusPage(ids.filter((id) => !(moved.has(id) && gone.has(id))).map(searched));
        const listings = (body as { requests: { listingId: string }[] }).requests.map(({ listingId }) => listingId);
        requests.push(listings);
        return ebay.answer(requests.length, listings);
      });
      const jobs = createEbayListingMatches({
        db,
        censusLimits: unlimited,
        eventStore: r.eventStore,
        ebayConnection: r.service,
        post,
        read: async (url) => {
          await ebay.read();
          const sku = /[?&]sku=card(\d+)/u.exec(url)?.[1];
          if (!sku) {
            const inside = [...moved].filter((id) => !hidden.has(id)).sort();
            return inside.length
              ? {
                  total: inside.length,
                  size: inside.length,
                  inventoryItems: inside.map((id) => ({
                    sku: "card" + id,
                    product: { title: "Card " + id },
                    condition: "LIKE_NEW",
                  })),
                }
              : { total: 0 };
          }
          return {
            total: 1,
            size: 1,
            offers: [
              {
                sku: "card" + sku,
                offerId: "9" + sku,
                listing: { listingId: sku, listingStatus: "ACTIVE" },
                status: "PUBLISHED",
                availableQuantity: 1,
                pricingSummary: { price: { currency: "USD", value: "15.00" } },
                format: "FIXED_PRICE",
                marketplaceId: "EBAY_US",
                merchantLocationKey: "made-by-ebay",
              },
            ],
          };
        },
      });
      const ask = (value: unknown) => jobs.listingMatches(target, { context: context(), value });
      const shown = async () => {
        const screen = await jobs.listingMatches(target);
        if (!("legacy" in screen)) throw new Error("expected a list, not " + JSON.stringify(screen));
        return screen;
      };
      const end = async () => {
        await finishListingCheck(db, jobs);
        return shown();
      };
      const scan = async () => {
        await ask({ intent: "scan" });
        return end();
      };
      const all = (screen: Awaited<ReturnType<typeof shown>>) => ({
        intent: "adopt",
        proof: screen.proof,
        choices: screen.legacy.rows.flatMap((row) => row.adoptKey ?? []),
        confirm: true,
      });
      return { ...seller, connectionId, ids, ebay, done, jobs, ask, shown, end, scan, all };
    }
    const titles = (ids: readonly string[]) => ids.map((id) => ({ title: "Card " + id }));

    it("moves 26 listings from one confirmation, past a refusal and a worker that stopped", async () => {
      const s = await sellerWithListings(26);
      const first = await s.scan();
      expect(first.legacy).toMatchObject({ adoptable: 26 });
      const sent = signal();
      s.ebay.answer = async (request, listings) => {
        if (request === 2) {
          // eBay moves these, and the worker is gone before it hears so.
          listings.forEach(s.done);
          sent.resolve();
          return new Promise(() => {});
        }
        return {
          status: 207,
          body: {
            responses: listings.map((id) =>
              id === s.ids[10] ? { listingId: id, statusCode: 400, errors: [{ errorId: 25002 }] } : s.done(id),
            ),
          },
        };
      };
      await s.ask(s.all(first));
      // The check before the move, then one request a pass.
      expect(await s.jobs.processListingCheck()).toBe(1);
      expect(s.ebay.requests).toEqual([]);
      expect(await s.jobs.processListingCheck()).toBe(1);
      expect(await s.jobs.listingMatches(s.target)).toMatchObject({ state: "checking", moving: { done: 5, of: 26 } });
      void s.jobs.processListingCheck();
      await sent.promise;
      await s.db.query("UPDATE channels_ebay_listing_checks SET due_at=now() WHERE connection_id=$1", [s.connectionId]);
      const last = await s.end();
      // Every listing was asked for once.
      expect(s.ebay.requests.map((listings) => listings.length)).toEqual([5, 5, 5, 5, 5, 1]);
      expect(s.ebay.requests.flat()).toEqual(s.ids);
      expect(last).toMatchObject({
        found: 25,
        linked: 25,
        adoption: { moved: 25, refused: [{ title: "Card " + s.ids[10], errorId: 25002 }], left: [], unclear: [] },
        legacy: { adoptable: 1, rows: [{ title: "Card " + s.ids[10] }] },
      });
      expect(last).not.toHaveProperty("state");
    });

    it("stops after two unclear answers, and the seller goes on with what is left", async () => {
      const s = await sellerWithListings(12);
      s.ebay.answer = async (request, listings) => {
        if (request === 1) listings.forEach(s.done);
        if (request <= 2) throw new Error("socket closed");
        return { status: 200, body: { responses: listings.map(s.done) } };
      };
      await s.ask(s.all(await s.scan()));
      const stopped = await s.end();
      expect(s.ebay.requests).toHaveLength(2);
      // Reading eBay again shows what did move. What it doesn't show may still be moving, and waits for the next check.
      expect(stopped).toMatchObject({
        linked: 5,
        adoption: { moved: 5, refused: [], left: titles(s.ids.slice(10)), unclear: titles(s.ids.slice(5, 10)) },
        legacy: { adoptable: 2 },
      });
      const blocked = stopped.legacy.rows.filter((row) => row.blocker === "move-open");
      expect(blocked.map(({ title }) => ({ title }))).toEqual(titles(s.ids.slice(5, 10)));
      const next = await s.scan();
      expect(next.legacy).toMatchObject({ adoptable: 7 });
      await s.ask(s.all(next));
      expect(await s.end()).toMatchObject({
        linked: 12,
        adoption: { moved: 7, refused: [], left: [], unclear: [] },
        legacy: { adoptable: 0, rows: [] },
      });
      expect(s.ebay.requests.slice(2).flat()).toEqual(s.ids.slice(5));
    });

    it("asks for nothing more once eBay limits requests", async () => {
      const s = await sellerWithListings(7);
      s.ebay.answer = async (request, listings) =>
        request === 2 ? { status: 429, body: {} } : { status: 200, body: { responses: listings.map(s.done) } };
      await s.ask(s.all(await s.scan()));
      expect(await s.end()).toMatchObject({
        adoption: { moved: 5, refused: [], left: titles(s.ids.slice(5)), unclear: [] },
        legacy: { adoptable: 2 },
      });
      expect(s.ebay.requests).toHaveLength(2);
      // What eBay was not asked to move is not remembered as asked for.
      const { rows } = await s.db.query(
        `SELECT payload->'adopted' AS adopted FROM event_store_events
         WHERE event_type='channels.ebay-listing-scan.completed' ORDER BY global_position DESC LIMIT 1`,
      );
      expect(rows).toEqual([{ adopted: s.ids.slice(0, 5) }]);
    });

    it("reads eBay again until it shows what it moved, and neither offers nor releases what it doesn't show", async () => {
      const held = async (s: Awaited<ReturnType<typeof sellerWithListings>>) =>
        (
          await s.db.query<{ held: string[] }>(
            `SELECT payload->'heldItems' AS held FROM event_store_events
             WHERE event_type='channels.ebay-listing-scan.completed' ORDER BY global_position DESC LIMIT 1`,
          )
        ).rows[0]!.held;
      const s = await sellerWithListings(4);
      const [late, slow, never] = s.ids as [string, string, string, string];
      const first = await s.scan();
      const [lateKey] = s.all(first).choices;
      s.ebay.hidden.add(late);
      s.ebay.read = async () => {
        // eBay shows it from the second look on.
        const { rows } = await s.db.query(
          "SELECT FROM channels_ebay_listing_checks WHERE connection_id=$1 AND request->'move'->>'looks'='2'",
          [s.connectionId],
        );
        if (rows.length) s.ebay.hidden.delete(late);
      };
      await s.ask({ ...s.all(first), choices: [lateKey] });
      const shown = await s.end();
      expect(shown).toMatchObject({ linked: 1, adoption: { moved: 1, unclear: [] }, legacy: { adoptable: 3 } });

      // The search has listings of every origin, so finding one there doesn't say that it stayed.
      s.ebay.hidden.add(slow);
      await s.ask({ ...s.all(shown), choices: s.all(shown).choices.slice(0, 1) });
      const behind = await s.end();
      expect(behind).toMatchObject({
        linked: 1,
        adoption: { moved: 1, left: [], unclear: [] },
        legacy: { adoptable: 2, rows: [{ title: "Card " + slow, blocker: "move-open", adoptKey: null }, {}, {}] },
      });
      expect(await held(s)).toContain("card" + slow);

      s.ebay.hidden.add(never);
      s.ebay.gone.add(never);
      await s.ask({ ...s.all(behind), choices: s.all(behind).choices.slice(0, 1) });
      expect(await s.end()).toMatchObject({
        state: "failed",
        reason: "adoption-uncertain",
        adoption: { moved: 1, refused: [], left: [], unclear: [] },
        proof: "",
      });
      expect(await held(s)).toContain("card" + never);
      expect(s.ebay.requests).toEqual([[late], [slow], [never]]);
    });

    it("keeps the list and the answers when eBay can't be read after the move", async () => {
      const s = await sellerWithListings(6);
      const first = await s.scan();
      await s.ask(s.all(first));
      s.ebay.answer = async (request, listings) => {
        s.ebay.read = async () => Promise.reject(new Error("socket closed"));
        if (request === 2) throw new Error("socket closed");
        return { status: 200, body: { responses: listings.map(s.done) } };
      };
      const kept = await s.end();
      expect(kept).toMatchObject({
        state: "failed",
        reason: "adoption-uncertain",
        confirmationFailed: true,
        adoption: { moved: 5, refused: [], left: [], unclear: titles(s.ids.slice(5)) },
        proof: "",
      });
      expect(kept.legacy.rows).toEqual(first.legacy.rows);
      s.ebay.read = async () => undefined;
      expect(await s.scan()).toMatchObject({ linked: 5, legacy: { adoptable: 1 } });
      expect(s.ebay.requests).toHaveLength(2);
    });

    it("keeps a list that can still be confirmed when the check before the move fails", async () => {
      const s = await sellerWithListings(2);
      const first = await s.scan();
      s.ebay.read = async () => Promise.reject(new Error("socket closed"));
      await s.ask(s.all(first));
      expect(await s.end()).toMatchObject({
        state: "failed",
        reason: "incomplete",
        confirmationFailed: true,
        proof: first.proof,
        legacy: first.legacy,
      });
      expect(s.ebay.requests).toEqual([]);
      s.ebay.read = async () => undefined;
      await s.ask(s.all(await s.shown()));
      expect(await s.end()).toMatchObject({ linked: 2, adoption: { moved: 2 } });
    });

    it("keeps a finished check, and goes on with one under way, when the seller's token is renewed", async () => {
      const s = await sellerWithListings(2);
      const renew = async () => {
        const { authorizationUrl } = await s.r.service.start(owner, true, s.connectionId);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        await s.r.service.callback(owner, state, "synthetic-code", context());
      };
      const first = await s.scan();
      const [before] = await f.envelopes();
      await renew();
      const [after] = await f.envelopes();
      expect(after).toMatchObject({ row_id: before!.row_id });
      expect(after!.token_generation).not.toBe(before!.token_generation);
      expect(await s.shown()).toEqual(first);
      let renewed = false;
      s.ebay.read = async () => {
        if (!renewed) await renew();
        renewed = true;
      };
      await s.ask(s.all(first));
      expect(await s.end()).toMatchObject({ linked: 2, adoption: { moved: 2 } });
    });
  });
  it("states eBay's condition from the item's own options, and finds a slab by its certificate alone", async () => {
    const db = f.db();
    const account = "acc_ebay_conditions";
    const { form, condition, gradingCompany, grade } = catalogSeedIds.dimensions;
    const add = async (id: string, options: Record<string, string>, gradedCard: object | null) => {
      await db.query(
        `INSERT INTO channels_inventory_item_facts
        (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
        VALUES ($1,$2,'printing-' || $1::text,'storage-1',1,now(),1)`,
        [id, account],
      );
      await db.query(
        `INSERT INTO channels_listing_publication_facts
        (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,listing_status,item_title,graded_card,updated_at,listing_stream_version)
        VALUES ('listing-' || $1::text,$2,$1,'printing-' || $1::text,1,$3,$1,'active',$1,$4,now(),1)`,
        [
          id,
          account,
          JSON.stringify(Object.entries(options).map(([dimensionId, optionId]) => ({ dimensionId, optionId }))),
          gradedCard && JSON.stringify(gradedCard),
        ],
      );
    };
    await add(
      "raw",
      {
        [form.dimensionId]: form.optionIds.raw,
        [condition.dimensionId]: condition.optionIds.excellent,
      },
      null,
    );
    await add(
      "slab",
      {
        [form.dimensionId]: form.optionIds.graded,
        [gradingCompany.dimensionId]: gradingCompany.optionIds.psa,
        [grade.dimensionId]: grade.optionIds.mint9,
      },
      { gradingCompany: "PSA", grade: "Mint 9", certificationNumber: "# 0012 34", conditionDescriptors: [] },
    );
    const find = (offers: Parameters<typeof matchingStock>[3]) =>
      matchingStock(
        db,
        account,
        {
          connectionId: "connection-without-mappings",
          setupGeneration: 1,
          policies: [],
          locationPairs: [
            { merchantLocationKey: "warehouse-1", storageLocationId: "storage-1", materialFingerprint: "" },
          ],
        },
        offers,
      );
    const sku = createHash("sha256").update("raw").digest("hex");
    expect(await find([{ product: null, variation: sku, certificate: null }])).toMatchObject([
      { itemId: "raw", graded: false, condition: JSON.stringify(["USED_VERY_GOOD", ["40001", "400015"]]) },
    ]);
    expect(await find([{ product: "unknown-epid", variation: "", certificate: "001234" }])).toMatchObject([
      {
        itemId: "slab",
        graded: true,
        certificate: "001234",
        condition: JSON.stringify(["LIKE_NEW", ["27501", "275010"], ["27502", "275022"]]),
      },
    ]);
    expect(await find([{ product: null, variation: "", certificate: "1234" }])).toEqual([]);
    // eBay calls this company only "Other", so its stock says which one it is.
    await add(
      "ags",
      {
        [form.dimensionId]: form.optionIds.graded,
        [gradingCompany.dimensionId]: gradingCompany.optionIds.ags,
        [grade.dimensionId]: grade.optionIds.number9,
      },
      { gradingCompany: "AGS", grade: "9", certificationNumber: "555", conditionDescriptors: [] },
    );
    expect(await find([{ product: null, variation: "", certificate: "555" }])).toMatchObject([
      {
        itemId: "ags",
        unnamedGrader: gradingCompany.optionIds.ags,
        condition: JSON.stringify(["LIKE_NEW", ["27501", "2750123"], ["27502", "275022"]]),
      },
    ]);
    expect((await find([{ product: null, variation: "", certificate: "001234" }]))[0]).not.toHaveProperty(
      "unnamedGrader",
    );
    // A mapping the seller accepted still decides.
    await db.query(
      `INSERT INTO channels_channel_mappings
      (connection_id,dimension,source_key,target_key,confidence_tier,review_status,provenance,evidence,updated_at,last_stream_version)
      VALUES ('connection-without-mappings','condition',$1,'NEW_OTHER','manual','accepted','operator','{}',now(),1)`,
      [`selected-option:${condition.dimensionId}:${condition.optionIds.excellent}`],
    );
    expect(await find([{ product: null, variation: sku, certificate: null }])).toMatchObject([
      { itemId: "raw", condition: "NEW_OTHER" },
    ]);
  });
  it("reserves listing census calls before a check starts and keeps the last results when the budget is spent", async () => {
    const db = f.db();
    // Reservations are application wide: start from none.
    await db.query("DELETE FROM channels_ebay_listing_census_reservations");
    const r = f.runtime();
    const authorization = await r.service.start(owner, true);
    const state = new URL(authorization.authorizationUrl).searchParams.get("state")!;
    const { connectionId } = await r.service.callback(owner, state, "synthetic-code", context());
    const target = { accountId: owner, connectionId };
    const setup = createEbaySellerSetupRuntime({
      db,
      eventStore: r.eventStore,
      ebayConnection: r.service,
      read: setupRead,
      storageLocationAuthority: {
        resolve: async ({ accountId, storageLocationId }) => ({
          accountId,
          storageLocationId,
          revision: 1,
          status: "active",
        }),
      },
    });
    await setup.select(target, choice(0), context());
    // Two census pages, so a one-call reservation runs out part way.
    const provider = vi.fn<EbayPost>(async (_url, _token, body) => {
      const cursor = (body as { variables: { input: { pagination: { pageCursor?: string } } } }).variables.input
        .pagination.pageCursor;
      return {
        status: 200,
        body: {
          data: {
            sellerListingSearch: {
              activeListings: {
                __typename: "SellerListings",
                listings: [legacyReference(cursor ? "legacy-2" : "legacy-1")],
                pagination: { nextCursor: cursor ? null : "c1", totalElements: 2 },
              },
            },
          },
        },
      };
    });
    const limits = {
      cooldownSeconds: 3600,
      sellerChecksPerDay: 4,
      appCallsPerDay: 10,
      callsPerCheck: 2,
      windowSeconds: 86400,
    };
    const create = (censusLimits: typeof limits) =>
      createEbayListingMatches({
        db,
        censusLimits,
        eventStore: r.eventStore,
        ebayConnection: r.service,
        read: async () => ({ total: 0 }),
        post: provider,
      });
    const jobs = create(limits);
    const scanCommand = { context: context(), value: { intent: "scan" } };
    const reservations = async () =>
      (
        await db.query<{ binding_id: string; intent: string; calls: number; used: number }>(
          "SELECT binding_id,intent,calls,used FROM channels_ebay_listing_census_reservations ORDER BY reserved_at,used",
        )
      ).rows.map(({ binding_id: _, ...row }) => row);

    expect(await jobs.listingMatches(target, scanCommand)).toEqual({ state: "checking", checked: 0, total: null });
    expect(await reservations()).toEqual([{ intent: "scan", calls: 2, used: 0 }]);
    expect(await jobs.processListingCheck()).toBe(1);
    const first = await jobs.listingMatches(target);
    expect(first).toMatchObject({ legacy: { census: "complete" } });
    // Settled to what the check used.
    expect(await reservations()).toEqual([{ intent: "scan", calls: 2, used: 2 }]);
    expect(provider).toHaveBeenCalledTimes(2);

    // Within the cooldown nothing starts and the last results stay, with the reason.
    expect(await jobs.listingMatches(target, scanCommand)).toMatchObject({
      ...first,
      deferred: "seller-cooldown",
      deferredAt: expect.any(String),
      managementAvailable: true,
    });
    expect(await reservations()).toHaveLength(1);
    expect(provider).toHaveBeenCalledTimes(2);

    // A reservation that runs out leaves the census deferred: nothing moves and the stock stays held.
    const short = create({ ...limits, cooldownSeconds: 0, callsPerCheck: 1 });
    await short.listingMatches(target, scanCommand);
    expect(await short.processListingCheck()).toBe(1);
    expect(await short.listingMatches(target)).toMatchObject({
      held: true,
      legacy: { census: "deferred", adoptable: 0, rows: [] },
    });
    expect(provider).toHaveBeenCalledTimes(3);
    expect((await reservations()).at(-1)).toEqual({ intent: "scan", calls: 1, used: 1 });

    // Another seller's use counts toward the application's day.
    await db.query(
      `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls,used)
       VALUES (gen_random_uuid(),'other-seller','scan',8,8)`,
    );
    expect(await short.listingMatches(target, scanCommand)).toMatchObject({
      deferred: "app-daily",
      legacy: { census: "deferred" },
    });
    await db.query("DELETE FROM channels_ebay_listing_census_reservations WHERE binding_id='other-seller'");
    expect(await short.listingMatches(target, scanCommand)).toEqual({ state: "checking", checked: 0, total: null });
    expect(await short.processListingCheck()).toBe(1);
    // Three long checks today: the last slot stays for managing.
    await db.query("UPDATE channels_ebay_listing_census_reservations SET calls=14");
    const long = create({ ...limits, cooldownSeconds: 0, appCallsPerDay: 1000 });
    expect(await long.listingMatches(target, scanCommand)).toMatchObject({
      deferred: "seller-daily",
      deferredAt: expect.any(String),
      managementAvailable: true,
    });
    expect(provider).toHaveBeenCalledTimes(4);
    expect(await reservations()).toHaveLength(3);
    const bindingId = (
      await db.query<{ binding_id: string }>(
        "SELECT binding_id FROM channels_ebay_seller_bindings WHERE current_connection_id=$1",
        [connectionId],
      )
    ).rows[0]!.binding_id;
    expect(await reserveListingCensus(db, bindingId, "manage", { ...limits, appCallsPerDay: 1000 })).toEqual(
      expect.objectContaining({ reservationId: expect.any(String) }),
    );
  });

  it("names the time a refused eBay check can start, and offers management only while it would be accepted", async () => {
    const db = f.db();
    await db.query("DELETE FROM channels_ebay_listing_census_reservations");
    const limits = {
      cooldownSeconds: 120,
      sellerChecksPerDay: 4,
      appCallsPerDay: 1000,
      callsPerCheck: 3,
      windowSeconds: 86400,
    };
    const reserve = (bindingId: string, intent: string, secondsAgo: number, calls = 14) =>
      db.query(
        `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls,used,reserved_at)
         VALUES (gen_random_uuid(),$1,$2,$3,$3,now()-make_interval(secs=>$4))`,
        [bindingId, intent, calls, secondsAgo],
      );
    const secondsUntilNext = async (refused: Awaited<ReturnType<typeof reserveListingCensus>>) => {
      if (!("deferred" in refused)) throw new Error("The check was not refused.");
      const { rows } = await db.query<{ seconds: number }>(
        "SELECT extract(epoch FROM $1::timestamptz-now())::float8 AS seconds",
        [refused.deferredAt],
      );
      return rows[0]!.seconds;
    };
    const near = (seconds: number, expected: number) => {
      expect(seconds).toBeGreaterThan(expected - 30);
      expect(seconds).toBeLessThanOrEqual(expected + 1);
    };

    // A second scan waits for the cooldown, not for the day; managing isn't spaced.
    await reserve("cooling", "scan", 20, 1);
    const cooling = await reserveListingCensus(db, "cooling", "scan", limits, false, 2);
    expect(cooling).toMatchObject({ deferred: "seller-cooldown", managementAvailable: true });
    near(await secondsUntilNext(cooling), 100);

    // Three of four used, each costing many calls: the fourth is kept, even from a scan that is willing to wait.
    await reserve("kept", "scan", 80000);
    await reserve("kept", "review", 70000);
    await reserve("kept", "scan", 20);
    const kept = await reserveListingCensus(db, "kept", "scan", limits, true, 2);
    expect(kept).toMatchObject({ deferred: "seller-daily", managementAvailable: true });
    near(await secondsUntilNext(kept), 6400);

    // All four used: managing waits for the oldest to expire, anything else for the second oldest.
    await reserve("kept", "manage", 10);
    const scan = await reserveListingCensus(db, "kept", "scan", limits, false, 2);
    expect(scan).toMatchObject({ deferred: "seller-daily", managementAvailable: false });
    near(await secondsUntilNext(scan), 16400);
    const manage = await reserveListingCensus(db, "kept", "manage", limits);
    expect(manage).toMatchObject({ deferred: "seller-daily", managementAvailable: false });
    near(await secondsUntilNext(manage), 6400);

    // The application's limit waits until enough calls have expired for a whole check.
    await reserve("busy", "scan", 86000, 1);
    await reserve("busy", "scan", 50000, 959);
    const busy = await reserveListingCensus(db, "new-seller", "manage", limits);
    expect(busy).toMatchObject({ deferred: "app-daily", managementAvailable: false });
    near(await secondsUntilNext(busy), 16400);
  });

  it("names the later time when several limits refuse an eBay check at once", async () => {
    const db = f.db();
    const limits = {
      cooldownSeconds: 120,
      sellerChecksPerDay: 4,
      appCallsPerDay: 1000,
      callsPerCheck: 3,
      windowSeconds: 86400,
    };
    const day = limits.windowSeconds;
    type Reserved = readonly [bindingId: string, intent: string, secondsAgo: number, calls: number];
    const only = async (...reservations: readonly Reserved[]) => {
      await db.query("DELETE FROM channels_ebay_listing_census_reservations");
      for (const reservation of reservations)
        await db.query(
          `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,reserved_at,calls,used)
           VALUES (gen_random_uuid(),$1,$2,now()-make_interval(secs=>$3),$4,$4)`,
          [...reservation],
        );
    };
    const secondsUntil = async (at: string | undefined) =>
      (await db.query<{ seconds: number }>("SELECT extract(epoch FROM $1::timestamptz-now())::float8 AS seconds", [at]))
        .rows[0]!.seconds;
    const near = async (at: string | undefined, expected: number) => {
      const seconds = await secondsUntil(at);
      expect(seconds).toBeGreaterThan(expected - 30);
      expect(seconds).toBeLessThanOrEqual(expected + 1);
    };
    const refused = async (intent: "scan" | "manage", mayWait = false) => {
      const answer = await reserveListingCensus(db, "seller", intent, limits, mayWait, intent === "scan" ? 2 : 0);
      if (!("deferred" in answer)) throw new Error("The check was not refused.");
      return answer;
    };
    // Four checks that cost many calls: the seller's day is used up until the oldest is a day old.
    const sellerDay = [70000, 60000, 50000, 40000].map((ago): Reserved => ["seller", "review", ago, 14]);

    // The calls of all sellers free up first, the seller's own day hours later.
    await only(["other", "scan", 86000, 950], ...sellerDay);
    const own = await refused("manage");
    expect(own).toMatchObject({ deferred: "app-daily", managementAvailable: false });
    await near(own.deferredAt, day - 70000);

    // The same for a move, whose time the screen shows before it is asked for. It leaves one check, so two have to go.
    const move = await refusedCensus(db, "seller", "adopt", limits);
    expect(move).toMatchObject({ reason: "app-daily" });
    await near(move?.at, day - 60000);

    // The other way round: the seller's own calls are too few to free those of all sellers.
    await only(["other", "scan", 30000, 999], ...sellerDay);
    await near((await refused("manage")).deferredAt, day - 30000);

    // A limit that doesn't refuse this check has no say: the seller has used one of four.
    await only(["other", "scan", 86000, 999], ["seller", "review", 100, 1]);
    await near((await refused("manage")).deferredAt, day - 86000);

    // The time between two scans can end last, unless the check would have waited for it.
    await only(["other", "scan", 86390, 999], ["seller", "scan", 20, 1]);
    await near((await refused("scan")).deferredAt, 100);
    await near((await refused("scan", true)).deferredAt, 10);

    // At the time it names, the check is accepted.
    await only(["other", "scan", 86000, 950], ...sellerDay);
    const { deferredAt } = await refused("manage");
    await db.query(
      "UPDATE channels_ebay_listing_census_reservations SET reserved_at=reserved_at-($1::timestamptz-now())-interval '1 second'",
      [deferredAt],
    );
    expect(await reserveListingCensus(db, "seller", "manage", limits)).toMatchObject({
      reservationId: expect.any(String),
    });
  });

  it("keeps the last seller check for management, with independent sellers and a serialized slot", async () => {
    const db = f.db();
    await db.query("DELETE FROM channels_ebay_listing_census_reservations");
    const limits = {
      cooldownSeconds: 0,
      sellerChecksPerDay: 24,
      appCallsPerDay: 10000,
      callsPerCheck: 1,
      windowSeconds: 86400,
    };
    for (let n = 0; n < 23; n++) {
      await db.query(
        `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls,used)
         VALUES (gen_random_uuid(),$1,'scan',11,11)`,
        ["seller-a"],
      );
      await db.query(
        `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls,used)
         VALUES (gen_random_uuid(),$1,'scan',11,11)`,
        ["seller-b"],
      );
    }

    const ordinary = await reserveListingCensus(db, "seller-a", "review", limits, false, 2);
    expect(ordinary).toMatchObject({
      deferred: "seller-daily",
      managementAvailable: true,
      deferredAt: expect.any(String),
    });
    const management = await reserveListingCensus(db, "seller-a", "manage", limits);
    expect(management).toMatchObject({ reservationId: expect.any(String) });
    const otherSeller = await reserveListingCensus(db, "seller-b", "manage", limits);
    expect(otherSeller).toMatchObject({ reservationId: expect.any(String) });

    for (let n = 0; n < 23; n++) {
      await db.query(
        `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls,used)
         VALUES (gen_random_uuid(),'seller-c','scan',11,11)`,
      );
    }
    // A check is reserved in the transaction that starts it, which is what holds the lock.
    const manage = (bindingId: string) =>
      withPgTransaction(db, (tx) => reserveListingCensus(tx, bindingId, "manage", limits));
    const [firstAvailable, secondAvailable] = await Promise.all([manage("seller-c"), manage("seller-c")]);
    expect([firstAvailable, secondAvailable].filter((result) => "reservationId" in result)).toHaveLength(1);
    expect([firstAvailable, secondAvailable].filter((result) => "deferred" in result)).toHaveLength(1);

    const [first, second] = await Promise.all([manage("seller-a"), manage("seller-a")]);
    expect([first, second].filter((result) => "reservationId" in result)).toHaveLength(0);
    expect([first, second]).toEqual([
      expect.objectContaining({ deferred: "seller-daily" }),
      expect.objectContaining({ deferred: "seller-daily" }),
    ]);
  });

  it("lets a store whose checks cost few calls go on past the day's number, and keeps the last two for a move and managing", async () => {
    const db = f.db();
    await db.query("DELETE FROM channels_ebay_listing_census_reservations");
    const used = (bindingId: string, checks: number, calls: number) =>
      db.query(
        `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls,used)
         SELECT gen_random_uuid(),$1,'scan',$3,$3 FROM generate_series(1,$2::integer)`,
        [bindingId, checks, calls],
      );
    const answers = async (bindingId: string) => {
      const refused = [];
      for (const intent of ["scan", "review", "adopt", "manage"] as const)
        if (await refusedCensus(db, bindingId, intent, { ...censusLimits, cooldownSeconds: 0 })) refused.push(intent);
      return refused;
    };
    // Two calls a check.
    await used("small", 86, 2);
    expect(await answers("small")).toEqual([]);
    await used("small", 1, 2);
    expect(await answers("small")).toEqual(["scan", "review"]);
    await used("small", 8, 2);
    expect(await answers("small")).toEqual(["scan", "review", "adopt"]);
    await used("small", 1, 2);
    expect(await answers("small")).toEqual(["scan", "review", "adopt", "manage"]);
    // Five calls a check, as for a thousand listings.
    await used("thousand", 34, 5);
    expect(await answers("thousand")).toEqual([]);
    await used("thousand", 1, 5);
    expect(await answers("thousand")).toEqual(["scan", "review"]);
    await used("thousand", 7, 5);
    expect(await answers("thousand")).toEqual(["scan", "review", "adopt"]);
    await used("thousand", 5, 5);
    expect(await answers("thousand")).toEqual(["scan", "review", "adopt"]);
    await used("thousand", 1, 5);
    expect(await answers("thousand")).toEqual(["scan", "review", "adopt", "manage"]);
    // The longest lists keep the day's number.
    await used("large", 21, 31);
    expect(await answers("large")).toEqual([]);
    await used("large", 1, 31);
    expect(await answers("large")).toEqual(["scan", "review"]);
  });
});

describe("a moved listing whose quantity only the listing search knows", () => {
  const listingId = "moved-1";
  const sku = "seller-hub-1";

  it.each([
    ["nothing sold", "never", [1]],
    ["it sold while the check read it, and the search did not say so yet", "during-check", [0]],
    ["it sold after the check", "after-check", [0]],
    ["it sold just before the change arrived", "during-change", [1, 0]],
  ] as const)("is told to eBay by the first change when %s", async (_, sale, sent) => {
    const { db, r, connectionId, target } = await sellerWithStock();
    // The offer never says how many are left, also after a change.
    const ebay = fakeEbay({ quantity: 1, sku, listingId, extra: { availableQuantity: undefined } });
    let managing = false;
    const jobs = createEbayListingMatches({
      db,
      censusLimits: unlimited,
      eventStore: r.eventStore,
      ebayConnection: r.service,
      read: async (url: string) =>
        url.includes("/inventory_item")
          ? {
              total: 1,
              inventoryItems: [{ sku, product: { epid: "567", title: "Dragonite" }, condition: "LIKE_NEW" }],
            }
          : {
              total: 1,
              offers: [
                {
                  sku,
                  offerId: "900",
                  listing: { listingId, listingStatus: "ACTIVE", soldQuantity: ebay.offer.sold },
                  status: "PUBLISHED",
                  pricingSummary: { price: { currency: "USD", value: "15.00" } },
                  format: "FIXED_PRICE",
                  marketplaceId: "EBAY_US",
                  merchantLocationKey: "warehouse-1",
                },
              ],
            },
      post: async () => {
        // The search comes after the offers were read.
        if (managing && sale === "during-check") ebay.sell();
        return censusPage([legacyReference(listingId)]);
      },
    });
    const run = async (value: unknown) => {
      await jobs.listingMatches(target, { context: context(), value });
      expect(await jobs.processListingCheck()).toBe(1);
      const screen = await jobs.listingMatches(target);
      if (!("rows" in screen)) throw new Error("expected a screen, not " + JSON.stringify(screen));
      return screen;
    };
    const linked = await run({ intent: "scan" });
    expect(linked).toMatchObject({ linked: 1, rows: [{ status: "linked", quantity: 1 }] });
    managing = true;
    expect(await run({ intent: "manage", proof: linked.proof, choices: [] })).toMatchObject({
      rows: [{ status: "managed", quantity: 1 }],
    });

    const channelListingId = deriveChannelListingId(connectionId, "listing-a");
    const projection = buildChannelListingStateProjectionHandlers(db);
    for (const event of await readCompleteStream(r.eventStore, {
      streamId: "channels.channel-listing-" + channelListingId,
    }))
      await projection[event.eventType]?.(toTransportEvent(event));
    // Chase Sets still counts the copy: no order was read yet.
    const { descriptors } = createEbayPublicationRuntime({
      db,
      ebayConnection: r.service,
      listingComposition: {
        resolveChannelPublishableQuantity: (async () => ({ kind: "resolved", publishableQuantity: 1 })) as never,
      },
      outboundSync: { clearOutboundOperationLane: vi.fn(), enqueueReconciliationRepair: vi.fn() },
      transport: ebay.transport,
    });
    const publication = createChannelProviderRegistry(descriptors).get({
      providerKey: "ebay",
      environment: "sandbox",
    })?.publication;
    if (!publication || !("updatePriceQuantity" in publication)) throw new Error("eBay publication is missing");
    if (sale === "after-check") ebay.sell();
    if (sale === "during-change") ebay.sellBeforeChanges(1);
    expect(
      await publication.updatePriceQuantity({
        operationId: "operation",
        connectionId,
        channelListingId,
        listingRevision: 1,
        quantity: 1,
        price: { amountMinor: 1500, currency: "USD" },
      }),
    ).toMatchObject({ kind: "succeeded" });
    expect(ebay.changes()).toEqual(
      sent.map((quantity) => ({
        requests: [
          {
            sku,
            shipToLocationAvailability: { quantity },
            offers: [{ offerId: "900", availableQuantity: quantity }],
          },
        ],
      })),
    );
    expect(ebay.offer.quantity).toBe(sent.at(-1));
  });
});
