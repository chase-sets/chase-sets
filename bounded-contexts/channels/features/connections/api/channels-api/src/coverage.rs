//! How much of a seller's stock had its TCGplayer market looked at today:
//! `connector-feed/read-model/market-coverage.ts`.

use crate::{coded, column, count, iso, millis, unkept};
use chase_sets_api_mounts::{
    Answer, Caller, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use http::StatusCode;
use serde_json::{Value, json};

pub const COVERAGE: &str = "WITH stock AS (
       SELECT DISTINCT catalog_item_id FROM channels_inventory_item_facts
       WHERE account_id=$1 AND total_quantity > 0
     ), eligible AS (
       -- Keep the product link check in step with readDueProducts in seller-market-evidence.ts.
       SELECT stock.catalog_item_id, split_part(ref.external_key, ':', 2) AS product_id
       FROM stock JOIN channels_external_catalog_item_reference_facts ref USING (catalog_item_id)
       WHERE ref.provider_key='tcgplayer' AND ref.link_state='linked'
         AND stock.catalog_item_id ~ '^[A-Za-z0-9_:-]{1,128}$'
         AND CASE WHEN ref.external_key ~ '^product:[1-9][0-9]{0,9}(:(foil|1st-edition|reverse-holofoil))?$'
                  THEN split_part(ref.external_key, ':', 2)::bigint <= 2147483647 ELSE false END
         AND EXISTS (
  SELECT substring(sku.external_key FROM 5)::bigint AS sku_id FROM channels_external_product_reference_facts sku
  WHERE sku.provider_key='tcgplayer' AND sku.catalog_item_id=stock.catalog_item_id
    AND sku.link_state='linked' AND sku.external_key ~ '^sku:[1-9][0-9]{0,14}$'
  UNION
  SELECT channel_tcgplayer_listing_sku(link.external_listing_id)::bigint FROM channels_listing_publication_facts listing
  JOIN channels_channel_listing_links link ON link.connection_id=$2 AND link.listing_id=listing.listing_id
  WHERE listing.account_id=$1 AND listing.catalog_item_id=stock.catalog_item_id
    AND channel_tcgplayer_listing_sku(link.external_listing_id) ~ '^[1-9][0-9]{0,14}$')
     ), observations AS (
       SELECT r.catalog_items->>c.key AS catalog_item_id, c.key AS product_id,
         c.value::timestamptz AS observed_at
       FROM channel_seller_market_evidence_requests r
       CROSS JOIN LATERAL jsonb_each_text(r.product_checks) c
       WHERE r.account_id=$1 AND r.connection_id=$2 AND r.admitted_at IS NOT NULL
         AND r.expires_at >= $3::timestamptz
     ), matched AS (
       SELECT catalog_item_id, max(observed_at) AS checked_at
       FROM eligible LEFT JOIN observations USING (catalog_item_id, product_id)
       GROUP BY 1
     )
     SELECT count(stock.catalog_item_id)::int AS total,
       count(stock.catalog_item_id) FILTER (WHERE matched.catalog_item_id IS NULL)::int AS unmatched,
       count(*) FILTER (WHERE checked_at > $4::timestamptz)::int AS fresh,
       max(checked_at) AS latest
     FROM channel_connections connection
     LEFT JOIN stock ON true
     LEFT JOIN matched USING (catalog_item_id)
     WHERE connection.account_id=$1 AND connection.connection_id=$2
       AND connection.provider_key='tcgplayer' AND connection.status IN ('active','paused')
     GROUP BY connection.connection_id";

/// `windowHours`
const HOURS: i64 = 24;

const HOUR: i64 = 3_600_000;

/// `sellerMarketEvidenceRequestRetentionSeconds`
pub const KEPT_DAYS: i64 = 7;

/// `GET /connections/{id}/market-coverage`
pub async fn today(db: &Pool, caller: &Caller, id: &str) -> Result<Answer, Failed> {
    let answer = if caller.may("inventory.view") {
        let told = read(db, &caller.account_id, id, millis(&now())?).await?;
        let missing = || coded(StatusCode::NOT_FOUND, "connection-not-found");
        told.map_or_else(missing, Answer::ok)
    } else {
        coded(StatusCode::FORBIDDEN, "authorization_forbidden")
    };
    Ok(unkept(answer, "no-store"))
}

async fn read(db: &Pool, account: &str, id: &str, now: i64) -> Result<Option<Value>, Failed> {
    let kept = iso(now - KEPT_DAYS * 24 * HOUR)?;
    let since = iso(now - HOURS * HOUR)?;
    let binds = [
        Bind::Text(account),
        Bind::Text(id),
        Bind::Text(&kept),
        Bind::Text(&since),
    ];
    let found = rows::all(db, COVERAGE, &binds).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    let latest = column(row, "latest")?.as_str().map(millis).transpose()?;
    let total = count(row, "total")?;
    let (fresh, unmatched) = (count(row, "fresh")?, count(row, "unmatched")?);
    Ok(Some(json!({
        "windowHours": HOURS,
        "total": total,
        "fresh": fresh,
        "notChecked": total - fresh - unmatched,
        "unmatched": unmatched,
        "latestMinutes": latest.map(|latest| minutes(now - latest)),
    })))
}

fn minutes(passed: i64) -> i64 {
    passed.div_euclid(60_000).max(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_minute_counts_once_it_is_over() {
        for (passed, told) in [(0, 0), (59_999, 0), (60_000, 1), (-1, 0), (-90_000, 0)] {
            assert_eq!(minutes(passed), told);
        }
    }
}
