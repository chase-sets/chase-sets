import { describe, expect, it, vi } from "vitest";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createEbaySellerSetupRuntime } from "../api/setup-runtime";
import { createEbayListingMatches } from "../api/listing-matches";
import { ebayPublicationScope } from "../read-model/listing-matches";
import { deriveChannelListingId } from "../../listing-composition/domain/canonical";
import { buildChannelListingStateProjectionHandlers } from "../../listing-composition/read-model/state-projection";
import { fixture, context, owner } from "./db-support";
import { choice, setupRead } from "./setup-fixtures";

const f = fixture("listing_matches");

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
      storageLocationAuthority: {
        resolve: async ({ accountId, storageLocationId }) => ({
          accountId,
          storageLocationId,
          revision: 1,
          status: "active",
        }),
      },
    });
    const read = vi.fn(async (url: string) =>
      url.includes("inventory_item")
        ? {
            total: 1,
            inventoryItems: [{ sku: "test", product: { epid: "567", title: "Dragonite" }, condition: "LIKE_NEW" }],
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
    const matches = createEbayListingMatches({ eventStore: r.eventStore, ebayConnection: r.service, read });
    const command = { context: context(), value: { choices: [] } };
    await expect(matches(target, command)).rejects.toThrow();
    await setup.select(target, choice(0), context());
    await expect(matches({ ...target, accountId: "acc_other" })).rejects.toThrow();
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
    expect(await matches(target, command)).toMatchObject({ untouched: 1, linked: 0 });
    expect(await scope("listing-a")).toBe("stale");
    expect(await scope("listing-b")).toBe("current");
    expect(await ebayPublicationScope(db, owner, "other-connection", "listing-b")).toBe("stale");
    await db.query(
      `INSERT INTO channels_channel_mappings
      (connection_id,dimension,source_key,target_key,confidence_tier,review_status,provenance,evidence,updated_at,last_stream_version)
      VALUES ($1,'condition','selected-option:condition:nm','LIKE_NEW','manual','accepted','operator','{}',now(),1)`,
      [connectionId],
    );
    expect(await matches(target)).toMatchObject({ exact: 1, linked: 0 });
    const streamId = "channels.channel-listing-" + deriveChannelListingId(connectionId, "listing-a");
    expect(await readCompleteStream(r.eventStore, { streamId })).toHaveLength(0);
    const attempts = await Promise.all([matches(target, command), matches(target, command)]);
    expect(attempts.map((screen) => screen.linked)).toEqual([1, 1]);
    expect(await scope("listing-a")).toBe("current");
    expect(
      await readCompleteStream(r.eventStore, { streamId: "channels.ebay-listing-scan-" + connectionId }),
    ).toHaveLength(2);
    const events = await readCompleteStream(r.eventStore, { streamId });
    expect(events).toHaveLength(1);
    expect(events[0]!.eventType).toBe("channels.channel-listing.existing-linked");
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
  });
});
