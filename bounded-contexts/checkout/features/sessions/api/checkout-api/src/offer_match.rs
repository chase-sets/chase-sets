//! One Offer beside the seller's best Listing for it: `getCheckoutSellOfferMatch`.

use crate::{Row, listed_options, whole};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;

pub(crate) const MATCH: &str = "\
SELECT
  offer.offer_id,
  offer.buyer_account_id,
  offer.catalog_catalog_item_id,
  offer.product_id,
  offer.item_title,
  offer.item_subtitle,
  offer.selected_options,
  offer.product_summary,
  offer.price_amount::text AS price_amount,
  offer.price_currency_code,
  offer.last_stream_version::integer AS last_stream_version,
  offer.quantity_requested,
  offer.status,
  offer.accepted_seller_account_id,
  offer.accepted_at::text AS accepted_at,
  offer.created_at::text AS created_at,
  offer.updated_at::text AS updated_at,
  buyer.display_name AS buyer_display_name,
  buyer.average_rating::text AS buyer_average_rating,
  COALESCE(buyer.review_count, 0)::integer AS buyer_review_count,
  matched_listing.listing_id,
  matched_listing.listing_price_amount::text AS listing_price_amount,
  matched_listing.listing_price_currency_code,
  matched_listing.listing_stream_version::integer AS listing_stream_version,
  matched_listing.listing_quantity_cap,
  matched_listing.listing_visible_quantity,
  matched_listing.listing_visible_quantity AS seller_available_quantity,
  (matched_listing.listing_price_amount - offer.price_amount)::numeric(12,2)::text AS offer_price_gap_amount,
  CASE
    WHEN matched_listing.listing_price_amount > 0
      THEN LEAST(ROUND((offer.price_amount / matched_listing.listing_price_amount) * 10000), 2147483647)::integer
    ELSE 0
  END AS offer_to_listing_price_bps,
  'available' AS seller_listing_availability_status
FROM checkout_sell_offer_pages AS offer
INNER JOIN LATERAL (
  SELECT
    option.listing_id,
    option.price_amount AS listing_price_amount,
    option.price_currency_code AS listing_price_currency_code,
    option.listing_stream_version AS listing_stream_version,
    option.listing_quantity_cap,
    stock.visible_quantity AS listing_visible_quantity
  FROM checkout_marketplace_seller_options AS option
  CROSS JOIN LATERAL (
    SELECT
      LEAST(
        option.listing_quantity_cap,
        GREATEST(
          COALESCE(option.supply_total_quantity, option.listing_quantity_cap) - COALESCE(option.active_held_quantity, 0),
          0
        )
      )::integer AS visible_quantity
  ) AS stock
  WHERE option.seller_account_id = $1
    AND option.status = 'active'
    AND option.product_id = offer.product_id
    AND option.price_currency_code IS NOT NULL
    AND offer.price_currency_code IS NOT NULL
    AND option.price_currency_code = offer.price_currency_code
  ORDER BY
    (stock.visible_quantity >= offer.quantity_requested) DESC,
    CASE
      WHEN option.price_amount > 0 THEN offer.price_amount / option.price_amount
      ELSE 0
    END DESC,
    option.price_amount ASC,
    option.updated_at DESC,
    option.listing_id ASC
  LIMIT 1
) AS matched_listing ON TRUE
LEFT JOIN checkout_seller_accounts AS buyer
  ON buyer.account_id = offer.buyer_account_id
WHERE offer.offer_id = $2
  AND offer.status = 'submitted'
  AND offer.price_currency_code IS NOT NULL
  AND offer.last_stream_version > 0
  AND buyer.status = 'active'
  AND NOT EXISTS (
    SELECT 1 FROM checkout_buyer_offer_standing AS standing
    WHERE standing.account_id = offer.buyer_account_id AND standing.offers_away
  )";

pub(crate) const NOT_FOUND: &str = "Offer match not found.";

pub async fn read(db: &Pool, seller: &str, offer: &str) -> Result<Answer, Failed> {
    let row = found(db, seller, offer).await?;
    Ok(crate::found(row, NOT_FOUND))
}

pub(crate) async fn found(db: &Pool, seller: &str, offer: &str) -> Result<Option<Row>, Failed> {
    let rows = all(db, MATCH, &[Bind::Text(seller), Bind::Text(offer)]).await?;
    rows.into_iter().next().map(mapped).transpose()
}

/// `mapOfferMatch`. Only an Offer that can still be accepted is read at all.
fn mapped(mut row: Row) -> Result<Row, Failed> {
    listed_options(&mut row);
    let version = row.get("last_stream_version").ok_or_else(unread)?.clone();
    let is_enough = whole(&row, "seller_available_quantity")? >= whole(&row, "quantity_requested")?;
    row.insert("offer_stream_version".into(), version);
    row.insert("can_fulfill".into(), is_enough.into());
    Ok(row)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn an_offer_can_be_filled_by_what_is_there() {
        for (available, can_fulfill) in [(3, true), (2, true), (1, false)] {
            let row = json!({
                "selected_options": null, "last_stream_version": 4, "quantity_requested": 2,
                "seller_available_quantity": available,
            });
            let told = mapped(row.as_object().unwrap().clone()).unwrap();
            assert_eq!(
                Value::Object(told),
                json!({
                    "selected_options": [], "last_stream_version": 4, "quantity_requested": 2,
                    "seller_available_quantity": available, "offer_stream_version": 4,
                    "can_fulfill": can_fulfill,
                })
            );
        }
    }
}
