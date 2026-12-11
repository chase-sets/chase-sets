SELECT DISTINCT ON (offer.product_id)
       offer.product_id,
       offer.offer_id
     FROM discovery_offer_demand_matches AS offer
     LEFT JOIN discovery_market_accounts AS account
       ON account.account_id = offer.buyer_account_id
     WHERE offer.catalog_catalog_item_id = $1
       AND offer.status = 'submitted'
           AND offer.price_currency_code IS NOT NULL
           AND offer.offer_stream_version > 0
           AND account.status = 'active'
           AND NOT EXISTS (
             SELECT 1 FROM discovery_buyer_offer_standing AS standing
             WHERE standing.account_id = offer.buyer_account_id AND standing.offers_away
           )
     ORDER BY
       offer.product_id ASC,
       offer.price_currency_code ASC,
       CASE WHEN offer.price_amount ~ '^[[:space:]]*0*[0-9]{1,10}([.][0-9]{1,2})?[[:space:]]*$' THEN offer.price_amount::numeric END DESC NULLS LAST,
       offer.quantity_requested DESC,
       offer.created_at ASC,
       offer.offer_id ASC
