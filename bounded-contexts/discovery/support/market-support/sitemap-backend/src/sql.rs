use super::Kind;

macro_rules! visible_listing {
    () => {
        "listing.status = 'active'
           AND account.status = 'active'
           AND listing.price_currency_code IS NOT NULL
           AND listing.listing_stream_version > 0
           AND account.seller_listing_availability_status = 'available'
           AND listing.product_measure_snapshot IS NOT NULL
           AND LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) > 0"
    };
}

impl Kind {
    pub(crate) fn count_sql(self) -> &'static str {
        match self {
            Self::Items => {
                "SELECT COUNT(*)::text AS count
       FROM discovery_item_detail_pages
       WHERE slug <> '' AND status = 'active'"
            }
            Self::Categories => {
                "SELECT COUNT(*)::text AS count
       FROM discovery_categories
       WHERE slug <> '' AND status = 'active' AND item_count > 0"
            }
            Self::Sellers => concat!(
                "SELECT COUNT(*)::text AS count
       FROM discovery_market_accounts AS account
       WHERE account.seller_slug <> ''
         AND account.status = 'active'
         AND EXISTS (
           SELECT 1
             FROM discovery_market_listings AS listing
             WHERE listing.account_id = account.account_id
               AND ",
                visible_listing!(),
                "
         )"
            ),
            Self::Listings => concat!(
                "SELECT COUNT(*)::text AS count
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       WHERE listing.listing_slug <> ''
         AND ",
                visible_listing!(),
                ""
            ),
            Self::Sets => {
                "SELECT COUNT(*)::text AS count
       FROM discovery_search_catalog_reference_records
       WHERE slug <> '' AND status = 'active'"
            }
        }
    }

    pub(crate) fn page_sql(self) -> &'static str {
        match self {
            Self::Items => {
                "SELECT slug, updated_at
         FROM discovery_item_detail_pages
         WHERE slug <> '' AND status = 'active'
         ORDER BY slug ASC
         LIMIT $1 OFFSET $2"
            }
            Self::Categories => {
                "SELECT slug, updated_at
         FROM discovery_categories
         WHERE slug <> '' AND status = 'active' AND item_count > 0
         ORDER BY slug ASC
         LIMIT $1 OFFSET $2"
            }
            Self::Sellers => concat!(
                "SELECT account.seller_slug, account.updated_at
         FROM discovery_market_accounts AS account
         WHERE account.seller_slug <> ''
           AND account.status = 'active'
           AND EXISTS (
             SELECT 1
               FROM discovery_market_listings AS listing
               WHERE listing.account_id = account.account_id
                 AND ",
                visible_listing!(),
                "
           )
         ORDER BY account.seller_slug ASC
         LIMIT $1 OFFSET $2"
            ),
            Self::Listings => concat!(
                "SELECT listing.listing_slug, listing.updated_at
         FROM discovery_market_listings AS listing
         INNER JOIN discovery_market_accounts AS account
           ON account.account_id = listing.account_id
         WHERE listing.listing_slug <> ''
           AND ",
                visible_listing!(),
                "
         ORDER BY listing.listing_slug ASC
         LIMIT $1 OFFSET $2"
            ),
            Self::Sets => {
                "SELECT slug, updated_at
         FROM discovery_search_catalog_reference_records
         WHERE slug <> '' AND status = 'active'
         ORDER BY slug ASC
         LIMIT $1 OFFSET $2"
            }
        }
    }
}
