import { expect, it, vi } from "vitest";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { module as channelsModule } from "../../../index";
import type { ChannelSkuReadPort, SkuProduct } from "../../connector-feed/domain/sku-reads";
import { deriveChannelSelectedOptionKey } from "../../listing-composition/domain/canonical";
import { buildChannelListingStateProjectionHandlers } from "../../listing-composition/read-model/state-projection";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { admitExport, connectionId, describeDb, liveExport, liveExportDatabase } from "./test-support";

const accountId = "synthetic-account";
const product: SkuProduct = {
  catalogItemId: "cat_umbreon",
  selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
};

describeDb("managing the TCGplayer listings a seller already has", () => {
  const h = liveExportDatabase("live_export_listing_links");
  const settled = new Map<string, SkuProduct | null>();
  const compose = () => {
    settled.clear();
    const port: ChannelSkuReadPort = {
      noteListed: vi.fn(async () => ({ opened: 0 })),
      linked: vi.fn(async () => true),
      pending: vi.fn(async () => false),
      claim: vi.fn(async () => []),
      record: vi.fn(async () => ({})),
      products: async ({ skuIds }) =>
        skuIds.flatMap((skuId) => (settled.has(skuId) ? [{ skuId, product: settled.get(skuId)! }] : [])),
      stockCount: vi.fn(async () => null),
    };
    return channelsModule.createServices(h.db, {
      channelSaleRecorder: async () => {
        throw new Error("unexpected-sale");
      },
      channelSkuReads: port,
    });
  };

  async function sellerListing(listingId: string) {
    await h.db.query(
      `INSERT INTO channels_connection_facts
       (connection_id,account_id,provider_key,environment,status,updated_at,connection_stream_version)
       VALUES ($1,$2,'tcgplayer','sandbox','active',now(),1) ON CONFLICT DO NOTHING`,
      [connectionId, accountId],
    );
    await h.db.query(
      `INSERT INTO channels_listing_publication_facts
       (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
        selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
       VALUES ($1,$2,'item_1',$3,'12.00','USD',10,$4::jsonb,$5,'active','Umbreon ex',now(),1)`,
      [
        listingId,
        accountId,
        product.catalogItemId,
        JSON.stringify(product.selectedOptions),
        deriveChannelSelectedOptionKey(product.selectedOptions),
      ],
    );
    await h.db.query(
      `INSERT INTO channels_inventory_item_facts
       (item_id,account_id,catalog_item_id,total_quantity,updated_at,item_stream_version)
       VALUES ('item_1',$1,$2,3,now(),1)`,
      [accountId, product.catalogItemId],
    );
    await h.db.query(
      `INSERT INTO channels_catalog_item_category_facts
       (catalog_item_id,category_id,assigned,updated_at,catalog_item_stream_version) VALUES ($1,'cards',true,now(),1)`,
      [product.catalogItemId],
    );
  }
  const listingEvents = async () =>
    (
      await h.db.query<{
        event_type: string;
        payload: Record<string, unknown>;
        stream_id: string;
        stream_version: string;
        global_position: string;
      }>(
        `SELECT event_type,payload,stream_id,stream_version::text,global_position::text FROM event_store_events
         WHERE stream_id LIKE 'channels.channel-listing-cl_%' ORDER BY event_store_events.global_position`,
      )
    ).rows;
  const project = async () => {
    const handlers = buildChannelListingStateProjectionHandlers(h.db);
    for (const row of await listingEvents())
      await handlers[row.event_type]!(
        buildTransportEvent(row.event_type, row.payload, {
          streamId: row.stream_id,
          streamVersion: Number(row.stream_version),
          globalPosition: row.global_position,
        }),
      );
  };
  const links = async () =>
    (
      await h.db.query<{ external_listing_id: string | null }>(
        `SELECT listing_id,external_listing_id,external_offer_id,publish_state,blocking_reason_codes
         FROM channels_channel_listing_links ORDER BY listing_id`,
      )
    ).rows;
  const dueAgain = () =>
    h.db.query("UPDATE channel_live_export_consumer SET listings_linked_at=now()-interval '6 minutes'");
  const rowId = (condition: string) => tcgplayerExternalListingId("product:123", condition);

  it("links a matched listing without sending anything, keeps it current once selling starts, and lets go of it when ignored", async () => {
    const services = compose();
    const { linkDueListings, consumeDueConnections } = services.liveExportSnapshots;
    await sellerListing("listing_1");
    await admitExport(h.db, "first", liveExport("2026-12-23T10:00:00.000Z"));
    expect(await consumeDueConnections()).toBe(1);

    // Inventory hasn't placed the SKU yet, so there is nothing to link, and the check isn't repeated at once.
    expect(await linkDueListings()).toBe(0);
    settled.set("123", product);
    expect(await linkDueListings()).toBe(0);
    await dueAgain();
    expect(await linkDueListings()).toBe(1);
    expect((await listingEvents()).map((row) => row.event_type)).toEqual([
      "channels.channel-listing.existing-managed",
      "channels.channel-listing.publication-blocked",
    ]);
    await project();
    expect(await links()).toEqual([
      {
        listing_id: "listing_1",
        external_listing_id: rowId("Near Mint"),
        external_offer_id: null,
        publish_state: "blocked",
        blocking_reason_codes: ["publication-settings-missing"],
      },
    ]);
    await dueAgain();
    expect(await linkDueListings()).toBe(0);

    await buildChannelListingStateProjectionHandlers(h.db)[
      "channels.channel-publication-configuration.settings-replaced"
    ]!(
      buildTransportEvent(
        "channels.channel-publication-configuration.settings-replaced",
        {
          connectionId,
          settings: {
            titlePrefix: "",
            titleSuffix: "",
            descriptionFooter: "",
            categoryAllowlist: null,
            excludedListingIds: [],
          },
        },
        {
          streamId: `channels.channel-publication-configuration-${connectionId}`,
          streamVersion: 1,
          globalPosition: "settings:1",
        },
      ),
    );
    const context = {
      tenantId: "tnt_synthetic",
      audit: { performedByUserId: "usr_synthetic", forAccountId: accountId },
    };
    expect(
      await services.listingComposition.recordChannelListingDesiredState(
        { connectionId, listingId: "listing_1" },
        context as never,
      ),
    ).toMatchObject({ kind: "applied", streamVersion: 3 });
    // Catalog knows no TCGplayer product for this item; the listing's own row is enough.
    expect((await listingEvents()).at(-1)).toMatchObject({
      event_type: "channels.channel-listing.desired-state-changed",
      payload: { intent: "update", draft: { price: { amountMinor: 1_200, currency: "USD" }, quantity: 3 } },
    });
    await project();

    settled.set("123", null);
    await dueAgain();
    expect(await linkDueListings()).toBe(1);
    await project();
    expect(await links()).toMatchObject([
      {
        listing_id: "listing_1",
        external_listing_id: null,
        publish_state: "blocked",
        blocking_reason_codes: ["provider-catalog-item-reference-unlinked"],
      },
    ]);

    // The change sent before it was let go finishes late, and must not link it again.
    const sent = (await listingEvents()).find((row) => row.event_type.endsWith("desired-state-changed"))!.payload;
    expect(
      await services.listingComposition.recordChannelListingPublicationOutcome(
        {
          connectionId,
          channelListingId: String(sent.channelListingId),
          operationId: "operation-late",
          reportedDesiredStateSequence: Number(sent.desiredStateSequence),
          reportedListingRevision: Number(sent.listingRevision),
          reportedDesiredStateHash: String(sent.desiredStateHash),
          outcome: { kind: "succeeded", externalListingId: rowId("Near Mint") },
          expectedStreamVersion: Number(sent.desiredStateSequence),
        },
        context as never,
      ),
    ).toMatchObject({ kind: "unchanged" });
  });

  it("follows the newest export's condition, and one of two simultaneous changes is refused", async () => {
    const services = compose();
    const { linkDueListings, consumeDueConnections } = services.liveExportSnapshots;
    await sellerListing("listing_1");
    settled.set("123", product);
    await admitExport(h.db, "first", liveExport("2026-12-23T10:00:00.000Z"));
    await consumeDueConnections();
    expect(await linkDueListings()).toBe(1);
    await project();
    await admitExport(
      h.db,
      "reworded",
      liveExport("2026-12-23T11:00:00.000Z", [
        { productId: "123", quantity: "2", price: "1.00", condition: "Near Mint Holofoil" },
      ]),
    );
    await consumeDueConnections();
    await dueAgain();
    expect(await linkDueListings()).toBe(1);
    await project();
    expect(await links()).toMatchObject([{ external_listing_id: rowId("Near Mint Holofoil") }]);

    const change = (externalListingId: string) =>
      services.listingComposition.linkExistingChannelListing(
        { connectionId, listingId: "listing_1", inventoryItemId: "item_1", externalListingId },
        { tenantId: "tnt_synthetic", audit: { performedByUserId: "usr_synthetic", forAccountId: accountId } } as never,
      );
    const results = await Promise.all([change(rowId("Lightly Played")), change(rowId("Near Mint"))]);
    expect(results.filter((result) => result.kind === "applied").length).toBeGreaterThanOrEqual(1);
    const versions = (await listingEvents()).map((row) => Number(row.stream_version));
    expect(versions).toEqual(versions.map((_, index) => index + 1));
    await project();
    const [linked] = await links();
    const last = (await listingEvents()).filter((row) => row.event_type.endsWith("existing-managed")).at(-1)!;
    expect(linked!.external_listing_id).toBe(last.payload.externalListingId);
    expect(await change(linked!.external_listing_id!)).toMatchObject({ kind: "unchanged" });
  });
});
