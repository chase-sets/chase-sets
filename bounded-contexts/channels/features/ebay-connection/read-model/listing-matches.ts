import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { centsToMoneyAmount, moneyToCents } from "@chase-sets/primitives/money";
import {
  deriveChannelPublishQuantity,
  CHANNEL_STOCK_ALLOCATION_BUFFER_POLICY_FALLBACK,
  type ChannelStockAllocationBufferPolicyValue,
  type ChannelStockAllocationFacts,
} from "../../listing-composition/domain/allocation";
import { applyChannelPriceIncrease } from "../../listing-composition/domain/price-increase";

import {
  ebayCertificate,
  ebayCondition,
  ebayConditionKey,
  identifyingCertificate,
  unnamedGrader,
} from "../domain/condition";
import { EbaySetupError } from "../domain/setup-material";
import type { Stock, Scan, EbayOffer } from "../domain/listing-matches";
import type { SetupSelection } from "../domain/setup-selection";

// An ePID must resolve to an accepted Catalog printing and its exact options.
// Without one, a SKU may only identify this seller's own item ID, and a slab's
// certificate its own graded card, never a title. eBay's condition follows from
// the item's options unless the seller mapped one.
export async function matchingStock(
  db: PgQueryable,
  accountId: string,
  setup: SetupSelection,
  // Inventory offers and listing census items: an ePID, a hashed seller SKU or a certificate.
  offers: readonly Pick<EbayOffer, "product" | "variation" | "certificate">[],
  buffer: ChannelStockAllocationBufferPolicyValue = CHANNEL_STOCK_ALLOCATION_BUFFER_POLICY_FALLBACK,
) {
  const products = offers.flatMap((o) => (o.product ? [o.product] : []));
  const skus = offers.filter((o) => !o.product).map((o) => o.variation);
  const certificates = offers.flatMap((o) => identifyingCertificate(o.certificate) ?? []);
  const { rows } = await db.query<
    Omit<Stock, "condition"> & {
      target: string | null;
      options: { dimensionId: string; optionId: string }[];
      mode: ChannelStockAllocationFacts["mode"] | null;
      partitions: ChannelStockAllocationFacts["partitions"] | null;
      cap: number | null;
      withhold: number | null;
      increase: number | null;
    }
  >(
    `SELECT l.listing_id AS "listingId", i.item_id AS "itemId", r.external_key AS product,
       concat_ws(':', l.listing_stream_version, i.item_stream_version, r.reference_stream_version, m.last_stream_version) AS revision,
       pairs."merchantLocationKey" AS location, m.target_key AS target, l.selected_options AS options, l.graded_card IS NOT NULL AS graded,
       l.graded_card->>'certificationNumber' AS certificate,
       i.total_quantity AS quantity, CASE WHEN l.price_currency_code='USD' THEN
         CASE WHEN l.channel_prices IS NULL THEN l.price_amount ELSE l.channel_prices->>'ebay' END END AS "priceUsd",
       l.item_title AS title, l.item_subtitle AS subtitle, a.mode, a.partitions, settings.publish_quantity_cap AS cap, settings.low_stock_withhold_units AS withhold,
       CASE WHEN l.channel_prices IS NULL THEN settings.price_increase_percent END AS increase
     FROM channels_listing_publication_facts l
     JOIN channels_inventory_item_facts i ON i.item_id=l.inventory_item_id AND i.account_id=l.account_id
       AND i.catalog_item_id=l.catalog_item_id
     JOIN jsonb_to_recordset($3::jsonb) AS pairs("merchantLocationKey" text,"storageLocationId" text)
       ON pairs."storageLocationId"=i.storage_location_id
     LEFT JOIN channels_inventory_allocation_facts a ON a.account_id=i.account_id AND a.item_id=i.item_id
     LEFT JOIN channels_connection_publication_settings settings ON settings.connection_id=$2
     LEFT JOIN channels_external_product_reference_facts r ON r.provider_key='ebay' AND r.external_key=ANY($4::text[]) AND r.link_state='linked'
       AND r.catalog_item_id=l.catalog_item_id AND r.selected_option_key=l.selected_option_key
       AND r.selected_options @> l.selected_options AND l.selected_options @> r.selected_options
     LEFT JOIN channels_channel_mappings m ON m.connection_id=$2 AND m.dimension='condition'
       AND m.review_status IN ('accepted','auto-accepted') AND m.target_key IS NOT NULL AND
       (CASE WHEN l.graded_card IS NOT NULL THEN
           m.source_key=concat('graded-condition:',l.graded_card->>'gradingCompany','|',l.graded_card->>'grade')
         ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(l.selected_options) opt
           WHERE m.source_key=concat('selected-option:', opt->>'dimensionId', ':', opt->>'optionId')) END)
     WHERE l.account_id=$1 AND (r.external_key IS NOT NULL OR encode(sha256(convert_to(i.item_id,'UTF8')),'hex')=ANY($5::text[])
         OR encode(sha256(convert_to(regexp_replace(i.item_id,'[^A-Za-z0-9]','','g'),'UTF8')),'hex')=ANY($5::text[])
         OR regexp_replace(regexp_replace(upper(normalize(l.graded_card->>'certificationNumber',NFKC)),'\\s','','g'),'^#','')=ANY($6::text[]))
       AND l.listing_status IN ('active','draft')
       AND i.total_quantity>0 AND l.quantity_cap>=i.total_quantity AND l.item_title IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM channels_inventory_hold_facts h WHERE h.item_id=i.item_id AND h.status='active')
     ORDER BY l.listing_id,r.external_key,location,m.target_key LIMIT 5001 FOR SHARE OF l,i`,
    [accountId, setup.connectionId, JSON.stringify(setup.locationPairs), products, skus, certificates],
  );
  if (rows.length > 5000) throw new EbaySetupError("incomplete");
  return rows.map(({ target, options, mode, partitions, cap, withhold, increase, ...row }) => {
    const standard = ebayCondition(options, row.graded);
    const unnamed = row.graded ? unnamedGrader(options) : null;
    return {
      ...row,
      ...(unnamed ? { unnamedGrader: unnamed } : {}),
      condition: target ?? (standard && ebayConditionKey(standard)),
      // What the listing would be published at here, so the review counts a raised price as a change.
      priceUsd:
        row.priceUsd === null || increase === null
          ? row.priceUsd
          : centsToMoneyAmount(applyChannelPriceIncrease(Number(moneyToCents(row.priceUsd)), increase)),
      publishQuantity: deriveChannelPublishQuantity({
        available: row.quantity,
        listingQuantityCap: row.quantity,
        channelConnectionId: setup.connectionId,
        connectionPublishQuantityCap: cap,
        connectionLowStockWithholdUnits: withhold,
        allocation: { mode: mode ?? "shared-pool", partitions: partitions ?? [] },
        buffer,
      }),
      certificate: ebayCertificate(row.certificate),
    };
  });
}

// The stable seller binding survives reconnects. A new connection must still
// review management, even when all the existing identities match.
export async function readScanHead(db: PgQueryable, streamId: string, accountId: string) {
  const { rows } = await db.query<{ stream_version: string; payload: Scan }>(
    `SELECT stream_version,payload FROM event_store_events
     WHERE stream_id=$1 AND for_account_id=$2 AND event_type='channels.ebay-listing-scan.completed'
     ORDER BY stream_version DESC LIMIT 1`,
    [streamId, accountId],
  );
  return rows[0];
}

export async function linkVersion(db: PgQueryable, streamId: string, ending = false) {
  const { rows } = await db.query<{ version: string; clean: boolean }>(
    `SELECT max(stream_version) AS version,
       coalesce((array_agg(event_type ORDER BY stream_version DESC)
         FILTER (WHERE event_type<>'channels.channel-listing.publication-blocked'))[1]
         ='channels.channel-listing.existing-ended',true) AS clean
     FROM event_store_events WHERE stream_id=$1`,
    [streamId],
  );
  const head = rows[0]!;
  if (ending ? !head.version || head.clean : !head.clean) throw new EbaySetupError("generation-conflict");
  return Number(head.version) || "no_stream";
}

// Read the committed scan in the same connection and setup generation. A
// complete scan releases unrelated stock; a link reserves its physical item
// for that one listing, even when another listing uses the same stock. Stock
// is only released once the census of listings made outside the Inventory API
// is complete too; scans from before that census hold it like unknown offers.
export async function ebayPublicationScope(
  db: PgQueryable,
  accountId: string,
  connectionId: string,
  listingId: string,
) {
  const { rows } = await db.query(
    `SELECT 1 FROM channels_ebay_seller_bindings b
      JOIN channels_ebay_seller_setup s ON s.connection_id=b.current_connection_id AND s.account_id=b.account_id
      JOIN event_store_streams h ON h.stream_id='channels.ebay-listing-scan-' || b.binding_id
      JOIN event_store_events e ON e.stream_id=h.stream_id AND e.stream_version=h.current_version
      JOIN channels_listing_publication_facts l ON l.account_id=b.account_id AND l.listing_id=$3
     WHERE b.account_id=$1 AND b.current_connection_id=$2
       AND e.event_type='channels.ebay-listing-scan.completed' AND e.for_account_id=b.account_id
       AND e.payload->>'connectionId'=b.current_connection_id AND e.payload->>'bindingId'=b.binding_id
       AND e.payload->>'setupGeneration'=s.setup_generation::text
       AND NOT EXISTS (SELECT 1 FROM channels_ebay_listing_checks c WHERE c.binding_id=b.binding_id
         AND c.connection_id=b.current_connection_id AND c.account_id=b.account_id AND c.state<>'complete')
       AND NOT (e.payload->'heldItems' ? l.inventory_item_id)
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(e.payload->'assigned') a
         WHERE a->>'inventoryItemId'=l.inventory_item_id AND
          (a->>'listingId'<>l.listing_id OR a->>'managed' IS DISTINCT FROM 'true' OR a->>'connectionId' IS DISTINCT FROM b.current_connection_id))
       AND ((e.payload->>'unidentified'='false' AND e.payload->>'legacy'='complete') OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(e.payload->'assigned') a
          WHERE a->>'listingId'=l.listing_id AND a->>'managed'='true' AND a->>'connectionId'=b.current_connection_id))
       AND NOT EXISTS (SELECT 1 FROM channels_external_product_reference_facts r
         WHERE r.provider_key='ebay' AND r.link_state='linked' AND r.catalog_item_id=l.catalog_item_id
           AND r.selected_option_key=l.selected_option_key AND e.payload->'heldProducts' ? r.external_key)`,
    [accountId, connectionId, listingId],
  );
  return rows.length === 1 ? ("current" as const) : ("stale" as const);
}
