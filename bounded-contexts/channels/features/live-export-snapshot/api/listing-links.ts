import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelSkuReadPort } from "../../connector-feed/domain/sku-reads";
import type { ChannelListingCompositionServices } from "../../listing-composition/api/runtime";
import { deriveChannelSelectedOptionKey } from "../../listing-composition/domain/canonical";
import { parseTcgplayerExternalListingId, tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { planListingLinks, type LinkableListing } from "../domain/listing-links";

type Dependencies = Readonly<{
  db: PgQueryable;
  /** What Inventory matched each SKU to. Absent, listings are never linked. */
  readSkuProducts?: ChannelSkuReadPort["products"];
  linkListing: ChannelListingCompositionServices["linkExistingChannelListing"];
  context: (accountId: string) => EventStoreContext;
}>;

const skusPerRead = 1_000;
const changesPerPass = 200;

/** The SKU a TCGplayer listing identity names. Exports key each row `product:<sku>`; the bare form is older. */
function skuOf(externalListingId: string): string | null {
  const key = parseTcgplayerExternalListingId(externalListingId)?.externalKey ?? "";
  return /^(?:product:)?([1-9]\d{0,15})$/.exec(key)?.[1] ?? null;
}

const productKey = (catalogItemId: string, selectedOptionKey: string) =>
  JSON.stringify([catalogItemId, selectedOptionKey]);

/**
 * Has each of a seller's listings manage the TCGplayer listing they already have for the same product,
 * so sales, prices and stock reach both. Nothing is sent to TCGplayer by linking.
 */
export function createLiveExportListingLinks(deps: Dependencies) {
  /** Returns how many listings changed, and whether every change found was made. */
  async function linkConnection(connection: Readonly<{ connectionId: string; accountId: string; snapshotId: string }>) {
    const { connectionId, accountId, snapshotId } = connection;
    const stored = await deps.db.query<{ external_key: string; condition_text: string | null }>(
      "SELECT external_key,condition_text FROM channel_inventory_snapshot_rows WHERE snapshot_id=$1",
      [snapshotId],
    );
    const rows = stored.rows.flatMap((row) => {
      const externalListingId = tcgplayerExternalListingId(row.external_key, row.condition_text);
      const skuId = skuOf(externalListingId);
      return skuId === null ? [] : [{ skuId, externalListingId }];
    });
    const found = await deps.db.query<{
      listing_id: string;
      inventory_item_id: string;
      catalog_item_id: string;
      selected_option_key: string;
      listing_status: string;
      external_listing_id: string | null;
      publish_state: string | null;
    }>(
      `SELECT listing.listing_id,listing.inventory_item_id,listing.catalog_item_id,listing.selected_option_key,
              listing.listing_status,link.external_listing_id,link.publish_state
       FROM channels_listing_publication_facts AS listing
       LEFT JOIN channels_channel_listing_links AS link
         ON link.connection_id=$1 AND link.listing_id=listing.listing_id
       WHERE listing.account_id=$2 ORDER BY listing.listing_id`,
      [connectionId, accountId],
    );
    const listings: LinkableListing[] = found.rows.map((row) => ({
      listingId: row.listing_id,
      inventoryItemId: row.inventory_item_id,
      productKey: productKey(row.catalog_item_id, row.selected_option_key),
      status: row.listing_status,
      externalListingId: row.external_listing_id,
      publishState: row.publish_state,
    }));
    if (!listings.length) return { changed: 0, finished: true };
    const linkedSkus = listings.flatMap((listing) => {
      const skuId = listing.externalListingId === null ? null : skuOf(listing.externalListingId);
      return skuId === null ? [] : [skuId];
    });
    const skuIds = [...new Set([...rows.map((row) => row.skuId), ...linkedSkus])];
    const products = new Map<string, string | null>();
    for (let start = 0; start < skuIds.length; start += skusPerRead)
      for (const { skuId, product } of await deps.readSkuProducts!({
        accountId,
        skuIds: skuIds.slice(start, start + skusPerRead),
      }))
        products.set(
          skuId,
          product && productKey(product.catalogItemId, deriveChannelSelectedOptionKey(product.selectedOptions)),
        );
    const changes = planListingLinks({ rows, listings, products, skuOf });
    const now = changes.slice(0, changesPerPass);
    // Recorded first: a sale made before the row changes hands belongs to the listing that held it.
    const handovers = now.filter((change) => change.handedOverSkuId !== undefined);
    if (handovers.length)
      await deps.db.query(
        `INSERT INTO channel_tcgplayer_row_handovers (connection_id,sku_id,handed_over_at,listing_id)
         SELECT $1,handover.sku_id,now(),handover.listing_id
         FROM unnest($2::text[],$3::text[]) AS handover(sku_id,listing_id) ON CONFLICT DO NOTHING`,
        [connectionId, handovers.map((change) => change.handedOverSkuId), handovers.map((change) => change.listingId)],
      );
    const context = deps.context(accountId);
    let changed = 0;
    // A listing that moved meanwhile is refused here and planned again on the next pass.
    for (const { listingId, inventoryItemId, externalListingId } of now)
      if (
        (await deps.linkListing({ connectionId, listingId, inventoryItemId, externalListingId }, context)).kind ===
        "applied"
      )
        changed += 1;
    return { changed, finished: changes.length <= changesPerPass };
  }

  return {
    /**
     * Every five minutes per connection, because Inventory matches SKUs and sellers add listings between
     * exports. One connection's failure never keeps the others waiting; the pass still fails so it is reported.
     */
    async linkDueListings(): Promise<number> {
      if (!deps.readSkuProducts) return 0;
      const due = await deps.db.query<{ connection_id: string; account_id: string; snapshot_id: string }>(
        `SELECT connection.connection_id,connection.account_id,newest.snapshot_id
         FROM channel_connections AS connection
         JOIN LATERAL (SELECT snapshot.snapshot_id FROM channel_inventory_snapshots AS snapshot
           WHERE snapshot.connection_id=connection.connection_id AND snapshot.surface='live'
           ORDER BY snapshot.snapshot_generation DESC LIMIT 1) AS newest ON true
         LEFT JOIN channel_live_export_consumer AS consumer ON consumer.connection_id=connection.connection_id
         WHERE connection.provider_key='tcgplayer' AND connection.status='active'
           AND (consumer.listings_linked_at IS NULL OR consumer.listings_linked_at<now()-interval '5 minutes')
         ORDER BY consumer.listings_linked_at NULLS FIRST,connection.connection_id LIMIT 20`,
      );
      const failures: unknown[] = [];
      let changed = 0;
      for (const row of due.rows) {
        let finished = true;
        try {
          const pass = await linkConnection({
            connectionId: row.connection_id,
            accountId: row.account_id,
            snapshotId: row.snapshot_id,
          });
          changed += pass.changed;
          finished = pass.finished;
        } catch (error) {
          failures.push(error);
        }
        // A store with more to link is due again at once, behind the stores already waiting.
        await deps.db.query(
          `INSERT INTO channel_live_export_consumer (connection_id,listings_linked_at)
           VALUES ($1,now()-CASE WHEN $2::boolean THEN interval '0' ELSE interval '5 minutes' END)
           ON CONFLICT (connection_id) DO UPDATE SET listings_linked_at=EXCLUDED.listings_linked_at`,
          [row.connection_id, finished],
        );
      }
      if (failures.length) throw failures[0];
      return changed;
    },
  };
}

export type LiveExportListingLinkServices = ReturnType<typeof createLiveExportListingLinks>;
