import type { PgQueryable } from "@chase-sets/event-core-postgres";

export const itemPageReaderViewsSql = `CREATE OR REPLACE VIEW public.discovery_item_page_reader_pages
WITH (security_invoker = false, security_barrier = true) AS
SELECT catalog_item_id, slug, language_code, title_i18n, title, subtitle_i18n, subtitle,
       display_badges, description_i18n, description, blueprint_id, blueprint, status,
       field_values, categories, tags, image_urls, product_asset_sets, image_fallback,
       product_schema, updated_at
FROM public.discovery_item_detail_pages;

CREATE OR REPLACE VIEW public.discovery_item_page_reader_aliases
WITH (security_invoker = false, security_barrier = true) AS
SELECT r.slug, p.catalog_item_id
FROM public.discovery_slug_redirects AS r
JOIN public.discovery_item_detail_pages AS p ON p.catalog_item_id = r.entity_id
WHERE r.entity_kind = 'item'
UNION ALL
SELECT r.slug, p.catalog_item_id
FROM public.discovery_slug_redirects AS r
JOIN public.discovery_item_detail_pages AS p ON p.slug = r.target_slug AND p.slug <> ''
WHERE r.entity_kind = 'item';

CREATE OR REPLACE VIEW public.discovery_item_page_reader_listings
WITH (security_invoker = false, security_barrier = true) AS
SELECT l.listing_id, l.listing_slug, l.product_slug, l.account_id, l.catalog_catalog_item_id,
       l.product_id, l.item_title, l.item_subtitle, l.selected_options, l.product_summary,
       l.graded_card, l.ship_from_code, l.price_amount, l.price_currency_code, l.listing_stream_version,
       l.shipping_allowance_percentage_bps, l.max_units_per_order, l.max_units_per_day,
       l.max_units_per_customer_account, l.status, a.seller_slug, a.seller_display_name,
       a.average_rating_as_seller::text AS seller_average_rating,
       COALESCE(a.rating_count_as_seller, 0)::integer AS seller_review_count,
       COALESCE(a.badges, '[]'::jsonb) AS seller_badges, a.founder_number AS seller_founder_number,
       COALESCE(a.seller_at_capacity, false) AS seller_at_capacity, stock.visible_quantity,
       l.created_at, l.updated_at
FROM public.discovery_market_listings AS l
JOIN public.discovery_market_accounts AS a ON a.account_id = l.account_id
CROSS JOIN LATERAL (
  SELECT LEAST(l.quantity_cap, GREATEST(COALESCE(l.supply_total_quantity, l.quantity_cap)
                                       - COALESCE(l.active_held_quantity, 0), 0)) AS visible_quantity
) AS stock
WHERE l.status = 'active' AND a.status = 'active' AND l.price_currency_code IS NOT NULL
  AND l.listing_stream_version > 0 AND a.seller_listing_availability_status = 'available'
  AND l.product_measure_snapshot IS NOT NULL AND stock.visible_quantity > 0;

CREATE OR REPLACE VIEW public.discovery_item_page_reader_offers
WITH (security_invoker = false, security_barrier = true) AS
SELECT o.offer_id, o.buyer_account_id, o.catalog_catalog_item_id, o.product_id, o.item_title,
       o.item_subtitle, o.selected_options, o.product_summary, o.price_amount, o.price_currency_code,
       o.offer_stream_version, o.quantity_requested, o.status, o.accepted_seller_account_id,
       o.accepted_at, a.seller_slug AS buyer_slug, a.seller_display_name AS buyer_display_name,
       a.average_rating_as_buyer::text AS buyer_average_rating,
       COALESCE(a.rating_count_as_buyer, 0)::integer AS buyer_review_count, o.created_at, o.updated_at
FROM public.discovery_offer_demand_matches AS o
JOIN public.discovery_market_accounts AS a ON a.account_id = o.buyer_account_id
WHERE o.status = 'submitted' AND o.price_currency_code IS NOT NULL AND o.offer_stream_version > 0
  AND a.status = 'active' AND NOT EXISTS (
    SELECT 1 FROM public.discovery_buyer_offer_standing AS standing
    WHERE standing.account_id = o.buyer_account_id AND standing.offers_away
  );

CREATE OR REPLACE VIEW public.discovery_item_page_reader_content_lines
WITH (security_invoker = false, security_barrier = true) AS
SELECT line_id, container_catalog_item_id, container_selected_options, container_product_id,
       contained_catalog_item_id, contained_selected_options, contained_product_id, quantity,
       content_type_id, content_type_display_name, inclusion_policy_id, inclusion_policy_display_name,
       resolution_status, target_lifecycle_status, updated_at
FROM public.discovery_item_detail_product_contents`;

/** Install in a single Discovery owner transaction. No grants or runtime registration. */
export async function installItemPageReaderViews(db: PgQueryable): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [
    "discovery-item-page-reader-views-lifecycle",
  ]);
  await db.query(itemPageReaderViewsSql);
}
