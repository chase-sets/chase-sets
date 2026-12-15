import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { channelListingEventCodec } from "../../listing-composition/domain/codecs";
import type { ChannelExistingListingLinked } from "../../listing-composition/domain/contracts";
import { EbaySetupError } from "../domain/setup-material";
import type { Stock } from "../domain/listing-matches";
import type { SetupSelection } from "../domain/setup-selection";

// Only accepted Catalog product references and condition mappings can identify a
// printing with its exact options. A seller's SKU or a similar title never can.
export async function matchingStock(db: PgQueryable, accountId: string, setup: SetupSelection, products: string[]) {
  const { rows } = await db.query<Stock>(
    `SELECT l.listing_id AS "listingId", i.item_id AS "itemId", r.external_key AS product,
       concat_ws(':', l.listing_stream_version, i.item_stream_version, r.reference_stream_version, m.last_stream_version) AS revision,
       pairs."merchantLocationKey" AS location, m.target_key AS condition, l.graded_card IS NOT NULL AS graded,
       l.graded_card->>'certificationNumber' AS certificate,
       i.total_quantity AS quantity, CASE WHEN l.price_currency_code='USD' THEN l.price_amount END AS "priceUsd",
       l.item_title AS title, l.item_subtitle AS subtitle
     FROM channels_listing_publication_facts l
     JOIN channels_inventory_item_facts i ON i.item_id=l.inventory_item_id AND i.account_id=l.account_id
       AND i.catalog_item_id=l.catalog_item_id
     JOIN jsonb_to_recordset($3::jsonb) AS pairs("merchantLocationKey" text,"storageLocationId" text)
       ON pairs."storageLocationId"=i.storage_location_id
     JOIN channels_external_product_reference_facts r ON r.provider_key='ebay' AND r.link_state='linked'
       AND r.catalog_item_id=l.catalog_item_id AND r.selected_option_key=l.selected_option_key
       AND r.selected_options @> l.selected_options AND l.selected_options @> r.selected_options
     JOIN channels_channel_mappings m ON m.connection_id=$2 AND m.dimension='condition'
       AND m.review_status IN ('accepted','auto-accepted') AND m.target_key IS NOT NULL AND
       (CASE WHEN l.graded_card IS NOT NULL THEN
           m.source_key=concat('graded-condition:',l.graded_card->>'gradingCompany','|',l.graded_card->>'grade')
         ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(l.selected_options) opt
           WHERE m.source_key=concat('selected-option:', opt->>'dimensionId', ':', opt->>'optionId')) END)
     WHERE l.account_id=$1 AND r.external_key=ANY($4::text[]) AND l.listing_status IN ('active','draft')
       AND i.total_quantity>0 AND l.quantity_cap>=i.total_quantity AND l.item_title IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM channels_inventory_hold_facts h WHERE h.item_id=i.item_id AND h.status='active')
     ORDER BY l.listing_id,r.external_key,location,m.target_key LIMIT 501 FOR SHARE OF l,i,r,m`,
    [accountId, setup.connectionId, JSON.stringify(setup.locationPairs), products],
  );
  if (rows.length > 500) throw new EbaySetupError("incomplete");
  return rows.map((row) => ({
    ...row,
    certificate: row.certificate?.normalize("NFKC").toUpperCase().replace(/\s/gu, "").replace(/^#/u, "") ?? null,
  }));
}

export async function readCommittedLinks(db: PgQueryable, accountId: string, bindingId: string) {
  // The seller binding is locked for the entire decision. Read the committed
  // identities, not a lagging projection, including links before a reconnect.
  const { rows } = await db.query<{ payload: ChannelExistingListingLinked["data"] }>(
    `SELECT payload FROM event_store_events
     WHERE event_type='channels.channel-listing.existing-linked' AND for_account_id=$1 AND payload->>'bindingId'=$2
     LIMIT 1001`,
    [accountId, bindingId],
  );
  if (rows.length > 1000) throw new EbaySetupError("incomplete");
  return rows.map(({ payload }) => {
    const event = channelListingEventCodec.decode({ eventType: "channels.channel-listing.existing-linked", payload });
    if (event.type !== "channels.channel-listing.existing-linked") throw new EbaySetupError("incomplete");
    return event.data;
  });
}

export async function readScanHead(db: PgQueryable, streamId: string, scan: unknown) {
  const { rows } = await db.query<{ stream_version: string; unchanged: boolean }>(
    `SELECT stream_version,payload=$2::jsonb AS unchanged FROM event_store_events
     WHERE stream_id=$1 ORDER BY stream_version DESC LIMIT 1`,
    [streamId, JSON.stringify(scan)],
  );
  return rows[0];
}

export async function linkVersion(db: PgQueryable, streamId: string) {
  const { rows } = await db.query<{ version: string; clean: boolean }>(
    `SELECT max(stream_version) AS version, bool_and(event_type='channels.channel-listing.publication-blocked') AS clean
     FROM event_store_events WHERE stream_id=$1`,
    [streamId],
  );
  const head = rows[0]!;
  if (head.version && !head.clean) throw new EbaySetupError("generation-conflict");
  return Number(head.version) || "no_stream";
}

// Read the committed scan in the same connection and setup generation. A
// complete scan releases unrelated stock; a link reserves its physical item
// for that one listing, even when another listing uses the same stock.
export async function ebayPublicationScope(
  db: PgQueryable,
  accountId: string,
  connectionId: string,
  listingId: string,
) {
  const { rows } = await db.query(
    `SELECT 1 FROM channels_ebay_seller_bindings b
      JOIN channels_ebay_seller_setup s ON s.connection_id=b.current_connection_id AND s.account_id=b.account_id
      JOIN event_store_streams h ON h.stream_id='channels.ebay-listing-scan-' || s.connection_id
      JOIN event_store_events e ON e.stream_id=h.stream_id AND e.stream_version=h.current_version
      JOIN channels_listing_publication_facts l ON l.account_id=b.account_id AND l.listing_id=$3
     WHERE b.account_id=$1 AND b.current_connection_id=$2 AND b.environment='sandbox'
       AND e.event_type='channels.ebay-listing-scan.completed' AND e.for_account_id=b.account_id
       AND e.payload->>'connectionId'=b.current_connection_id AND e.payload->>'bindingId'=b.binding_id
       AND e.payload->>'setupGeneration'=s.setup_generation::text
       AND NOT (e.payload->'heldItems' ? l.inventory_item_id)
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(e.payload->'assigned') a
         WHERE a->>'itemId'=l.inventory_item_id AND a->>'listingId'<>l.listing_id)
       AND NOT EXISTS (SELECT 1 FROM channels_external_product_reference_facts r
         WHERE r.provider_key='ebay' AND r.link_state='linked' AND r.catalog_item_id=l.catalog_item_id
           AND r.selected_option_key=l.selected_option_key AND e.payload->'heldProducts' ? r.external_key)`,
    [accountId, connectionId, listingId],
  );
  return rows.length === 1 ? ("current" as const) : ("stale" as const);
}
