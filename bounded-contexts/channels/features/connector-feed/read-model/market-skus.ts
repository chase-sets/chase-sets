/**
 * The TCGplayer SKUs to read market prices for: the ones Catalog links to the item, and the ones
 * this connection's own listings of the item carry. Catalog links only a few SKUs, so without the
 * seller's own most of their cards would have nothing to read. The request queue and the coverage
 * report share this, so they agree on what can be checked. A delisted listing keeps its SKU, so a
 * card back in stock has prices before it is listed again; ending a wrong match clears the SKU.
 * Arguments are SQL expressions.
 */
export const marketSkusSql = (sql: Readonly<{ catalogItemId: string; connectionId: string; accountId: string }>) => `
  SELECT substring(sku.external_key FROM 5)::bigint AS sku_id FROM channels_external_product_reference_facts sku
  WHERE sku.provider_key='tcgplayer' AND sku.catalog_item_id=${sql.catalogItemId}
    AND sku.link_state='linked' AND sku.external_key ~ '^sku:[1-9][0-9]{0,14}$'
  UNION
  SELECT channel_tcgplayer_listing_sku(link.external_listing_id)::bigint FROM channels_listing_publication_facts listing
  JOIN channels_channel_listing_links link ON link.connection_id=${sql.connectionId} AND link.listing_id=listing.listing_id
  WHERE listing.account_id=${sql.accountId} AND listing.catalog_item_id=${sql.catalogItemId}
    AND channel_tcgplayer_listing_sku(link.external_listing_id) ~ '^[1-9][0-9]{0,14}$'`;
