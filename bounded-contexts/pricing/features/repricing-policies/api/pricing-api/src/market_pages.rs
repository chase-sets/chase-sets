//! The market of a card as anybody may read it, and which cards have one:
//! `public-market-pages/api/route.ts` with `public-market-pages/read-model/queries.ts`. No account
//! is in any of it.

use crate::{
    Row, counted,
    market::{self, Product, Sales},
    policy, text,
};
use chase_sets_api_mounts::{
    Answer, Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::{js, time};
use http::{HeaderValue, StatusCode};
use serde_json::{Value, json};

pub const NOT_FOUND: &str = "Market page not found.";

const ITEM: &str = "SELECT catalog_item_id AS \"catalogItemId\", title, subtitle, slug \
    FROM pricing_catalog_item_inputs WHERE status = 'active' AND (slug = $1 OR catalog_item_id = $1) LIMIT 1";

const TRADED: &str = "SELECT product_id FROM pricing_product_market_aggregates WHERE catalog_catalog_item_id = $1 \
    GROUP BY product_id ORDER BY SUM(trade_count_30d + trade_count_90d) DESC, product_id LIMIT 1";

const LISTED: &str = "SELECT product_id FROM pricing_market_listing_inputs \
    WHERE catalog_catalog_item_id = $1 AND status = 'active' \
    GROUP BY product_id ORDER BY COUNT(*) DESC, product_id LIMIT 1";

/// Of listings with stock that is not held. Whether a seller can be bought from is not known here.
const ASKS: &str = "SELECT listing.price_currency_code AS currency, MIN(listing.price_amount)::text AS least, \
        COUNT(*)::integer AS count \
    FROM pricing_market_listing_inputs AS listing \
    JOIN pricing_inventory_item_inputs AS inventory ON inventory.item_id = listing.inventory_item_id \
    LEFT JOIN LATERAL ( \
        SELECT SUM(hold.quantity) AS quantity FROM pricing_inventory_hold_inputs AS hold \
        WHERE hold.item_id = inventory.item_id AND hold.status = 'active' \
    ) AS held ON TRUE \
    WHERE listing.catalog_catalog_item_id = $1 AND listing.product_id = $2 \
        AND listing.status = 'active' AND listing.last_stream_version > 0 \
        AND LEAST(listing.quantity_cap, GREATEST(inventory.total_quantity - COALESCE(held.quantity, 0), 0)) > 0 \
    GROUP BY listing.price_currency_code ORDER BY listing.price_currency_code";

const SLUGS: &str = "SELECT catalog_item.slug, MAX(aggregate.updated_at) AS \"updatedAt\" \
    FROM pricing_catalog_item_inputs AS catalog_item \
    JOIN pricing_product_market_aggregates AS aggregate \
        ON aggregate.catalog_catalog_item_id = catalog_item.catalog_item_id \
    WHERE catalog_item.status = 'active' AND catalog_item.slug IS NOT NULL \
    GROUP BY catalog_item.slug ORDER BY MAX(aggregate.updated_at) DESC LIMIT $1";

/// `GET /public/market-pages`
pub async fn all(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let Some(limit) = limit(query) else {
        return Ok(Answer::error(
            StatusCode::BAD_REQUEST,
            "invalid_query",
            "The limit must be a whole number.",
        ));
    };
    let items = rows::all(db, SLUGS, &[Bind::Whole(limit)]).await?;
    let count = items.len();
    Ok(Answer::ok(json!({ "items": items, "count": count })))
}

/// Up to 50,000, and 5,000 where the query has no number above 0. None for a part of a page.
fn limit(query: &Query) -> Option<i64> {
    let asked = query.get("limit").map(coerce::number_of);
    let asked = asked.filter(|limit| limit.is_finite() && *limit > 0.0);
    rows::whole(asked.unwrap_or(5_000.0).clamp(1.0, 50_000.0))
}

/// `GET /public/market-pages/{slug}`, or by the id of an item.
pub async fn one(db: &Pool, slug: &str) -> Result<Answer, Failed> {
    let now = now();
    let display = policy::display(db, &now).await?;
    let sample = policy::minimum_sample(db, &now).await?;
    let today = &now[..10];
    let from = days_before(today, display.history_days).ok_or_else(rows::unread)?;
    let Some(page) = page(db, js::trim(slug), (&from, today), sample).await? else {
        return Ok(Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND));
    };
    let control = format!(
        "public, max-age=60, s-maxage={}, stale-while-revalidate=3600",
        display.cache_seconds
    );
    let control = HeaderValue::from_str(&control).map_err(|_| rows::unread())?;
    Ok(market::cached(Answer::ok(page), control))
}

/// `getPublicMarketPageData`: of the product of the item that is traded most, or else listed most.
async fn page(
    db: &Pool,
    slug: &str,
    (from, to): (&str, &str),
    sample: i64,
) -> Result<Option<Value>, Failed> {
    if slug.is_empty() {
        return Ok(None);
    }
    let item = rows::all(db, ITEM, &[Bind::Text(slug)]).await?.pop();
    let has_address = |row: &Row| row["slug"].as_str().is_some_and(|slug| !slug.is_empty());
    let Some(mut told) = item.filter(has_address) else {
        return Ok(None);
    };
    let item = text(&told, "catalogItemId")?.to_owned();
    let of = [Bind::Text(&item)];
    let mut product = rows::all(db, TRADED, &of).await?.pop();
    if product.is_none() {
        product = rows::all(db, LISTED, &of).await?.pop();
    }
    let product = product.map(|row| text(&row, "product_id").map(str::to_owned));
    let product = product.transpose()?;
    let market = match &product {
        Some(id) => {
            let product = Product { item: &item, id };
            market_of(db, product, (from, to), sample).await?
        }
        None => json!({
            "series": [],
            "aggregates": [],
            "marketState": null,
            "liveAsks": [],
            "unpricedBuyableListingCount": 0,
        }),
    };
    told.insert("productId".into(), product.into());
    if let Value::Object(market) = market {
        told.extend(market);
    }
    Ok(Some(told.into()))
}

async fn market_of(
    db: &Pool,
    product: Product<'_>,
    (from, to): (&str, &str),
    sample: i64,
) -> Result<Value, Failed> {
    let (aggregates, state) = market::snapshot(db, product).await?;
    let asks = rows::all(
        db,
        ASKS,
        &[Bind::Text(product.item), Bind::Text(product.id)],
    )
    .await?;
    let mut series = Vec::new();
    for aggregate in &aggregates {
        let sales = Sales {
            currency: text(aggregate, "currencyCode")?,
            from,
            to,
            bucket: None,
        };
        series.extend(market::sold(db, product, sales, sample).await?);
    }
    let (priced, unpriced): (Vec<Row>, Vec<Row>) =
        asks.into_iter().partition(|row| !row["currency"].is_null());
    let unpriced = unpriced.first().map(|row| counted(row, "count"));
    let asks = priced.into_iter().map(|row| {
        json!({
            "currencyCode": row["currency"],
            "minAskAmount": row["least"],
            "buyableListingCount": row["count"],
        })
    });
    Ok(json!({
        "series": series,
        "aggregates": aggregates,
        "marketState": state,
        "liveAsks": asks.collect::<Vec<_>>(),
        "unpricedBuyableListingCount": unpriced.transpose()?.unwrap_or(0),
    }))
}

/// A day so many days before another.
fn days_before(day: &str, days: i64) -> Option<String> {
    let mut parts = day.split('-').map(str::parse::<i64>);
    let mut part = || parts.next()?.ok();
    let day = time::days_from_civil(part()?, part()?, part()?);
    let (year, month, day) = time::civil_from_days(day - days);
    Some(format!("{year:04}-{month:02}-{day:02}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_day_is_so_many_days_before_another() {
        for (day, days, before) in [
            ("2026-12-28", 0, "2026-12-28"),
            ("2026-03-01", 1, "2026-02-28"),
            ("2024-03-01", 1, "2024-02-29"),
            ("2026-01-01", 365, "2025-01-01"),
        ] {
            assert_eq!(days_before(day, days).as_deref(), Some(before));
        }
        assert_eq!(days_before("today", 1), None);
    }

    #[test]
    fn a_list_is_as_long_as_a_number_above_nothing_says() {
        for (query, told) in [
            ("", Some(5_000)),
            ("limit=", Some(5_000)),
            ("limit=0", Some(5_000)),
            ("limit=-3", Some(5_000)),
            ("limit=ten", Some(5_000)),
            ("limit=Infinity", Some(5_000)),
            ("limit=3", Some(3)),
            ("limit=0.5", Some(1)),
            ("limit=1e9", Some(50_000)),
            ("limit=2.5", None),
        ] {
            assert_eq!(limit(&Query::parse(Some(query))), told, "{query}");
        }
    }
}
