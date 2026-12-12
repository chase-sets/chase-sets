SELECT DISTINCT ON (offer.product_id)
       offer.product_id,
       offer.offer_id
     FROM public.discovery_item_page_reader_offers AS offer
     WHERE offer.catalog_catalog_item_id = $1
     ORDER BY
       offer.product_id ASC,
       offer.price_currency_code ASC,
       CASE WHEN offer.price_amount ~ '^[[:space:]]*0*[0-9]{1,10}([.][0-9]{1,2})?[[:space:]]*$' THEN offer.price_amount::numeric END DESC NULLS LAST,
       offer.quantity_requested DESC,
       offer.created_at ASC,
       offer.offer_id ASC
