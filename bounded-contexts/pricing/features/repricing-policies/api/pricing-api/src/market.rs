//! What a product sold for and is asked for: `market-rollups/api/route.ts` with
//! `market-rollups/read-model/queries.ts`. Anybody may read it, and so may a shared cache.

use crate::{Row, policy};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use http::{HeaderValue, StatusCode, header};
use serde_json::{Value, json};

pub const CURRENCY: &str = "currencyCode must be a three-letter uppercase currency code.";
pub const DAYS: &str = "from and to must be ISO calendar dates (YYYY-MM-DD).";
pub const GRANULARITY: &str = "granularity must be daily, weekly, or monthly.";

/// Amounts and shares are read as text, which is how they are told.
const DAILY: &str = "SELECT day::text AS day, currency_code AS \"currencyCode\", \
        first_price_amount::text AS \"firstPriceAmount\", last_price_amount::text AS \"lastPriceAmount\", \
        min_price_amount::text AS \"minPriceAmount\", max_price_amount::text AS \"maxPriceAmount\", \
        CASE WHEN trade_count >= $5 THEN median_price_amount::text END AS \"medianPriceAmount\", \
        unit_volume AS \"unitVolume\", trade_count AS \"tradeCount\", \
        verified_trade_count AS \"verifiedTradeCount\" \
    FROM pricing_daily_product_rollups \
    WHERE catalog_catalog_item_id = $1 AND product_id = $2 \
        AND day BETWEEN $3::date AND $4::date AND currency_code = $6 \
    ORDER BY day";

/// The median of a longer time is that of its days, each as heavy as its trades.
const BUCKETS: &str = "SELECT date_trunc($7, day)::date::text AS day, currency_code AS \"currencyCode\", \
        (array_agg(first_price_amount ORDER BY day) FILTER (WHERE first_price_amount IS NOT NULL))[1]::text \
            AS \"firstPriceAmount\", \
        (array_agg(last_price_amount ORDER BY day DESC) FILTER (WHERE last_price_amount IS NOT NULL))[1]::text \
            AS \"lastPriceAmount\", \
        MIN(min_price_amount)::text AS \"minPriceAmount\", MAX(max_price_amount)::text AS \"maxPriceAmount\", \
        CASE WHEN SUM(trade_count) >= $5 AND SUM(trade_count) FILTER (WHERE median_price_amount IS NOT NULL) > 0 \
            THEN ROUND(SUM(median_price_amount * trade_count) FILTER (WHERE median_price_amount IS NOT NULL) \
                / NULLIF(SUM(trade_count) FILTER (WHERE median_price_amount IS NOT NULL), 0), 2)::text \
            END AS \"medianPriceAmount\", \
        SUM(unit_volume)::integer AS \"unitVolume\", SUM(trade_count)::integer AS \"tradeCount\", \
        SUM(verified_trade_count)::integer AS \"verifiedTradeCount\" \
    FROM pricing_daily_product_rollups \
    WHERE catalog_catalog_item_id = $1 AND product_id = $2 \
        AND day BETWEEN $3::date AND $4::date AND currency_code = $6 \
    GROUP BY date_trunc($7, day), currency_code ORDER BY date_trunc($7, day)";

const AGGREGATES: &str = "SELECT currency_code AS \"currencyCode\", last_sold_at AS \"lastSoldAt\", \
        last_sold_price_amount::text AS \"lastSoldPriceAmount\", median_price_30d::text AS \"medianPrice30d\", \
        volume_30d AS \"volume30d\", trade_count_30d AS \"tradeCount30d\", \
        median_price_90d::text AS \"medianPrice90d\", volume_90d AS \"volume90d\", \
        trade_count_90d AS \"tradeCount90d\", sell_through_rate::text AS \"sellThroughRate\" \
    FROM pricing_product_market_aggregates WHERE catalog_catalog_item_id = $1 AND product_id = $2 \
    ORDER BY trade_count_90d DESC, currency_code";

const STATE: &str = "SELECT day::text AS day, active_listing_count AS \"activeListingCount\", \
        min_ask_amount::text AS \"minAskAmount\", open_offer_count AS \"openOfferCount\", \
        max_bid_amount::text AS \"maxBidAmount\", spread_amount::text AS \"spreadAmount\" \
    FROM pricing_market_state_snapshots WHERE catalog_catalog_item_id = $1 AND product_id = $2 \
    ORDER BY day DESC LIMIT 1";

/// A product: an item of the catalog, and which form of it.
#[derive(Clone, Copy)]
pub struct Product<'a> {
    pub item: &'a str,
    pub id: &'a str,
}

/// What a product sold for in one currency, from one day to another.
#[derive(Clone, Copy)]
pub struct Sales<'a> {
    pub currency: &'a str,
    pub from: &'a str,
    pub to: &'a str,
    /// `date_trunc`'s name of the time each point stands for. A day without one.
    pub bucket: Option<&'a str>,
}

fn refused(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "invalid_request", message)
}

/// An answer a shared cache may keep.
pub fn cached(mut answer: Answer, control: HeaderValue) -> Answer {
    answer.headers.push((header::CACHE_CONTROL, control));
    answer
}

/// `GET /market-rollups/{catalogItemId}/{productId}/series`
pub async fn series(db: &Pool, product: Product<'_>, query: &Query) -> Result<Answer, Failed> {
    let Some(currency) = query.get("currencyCode").filter(|text| is_currency(text)) else {
        return Ok(refused(CURRENCY));
    };
    let day = |name: &str| query.get(name).filter(|text| is_day(text));
    let Some((from, to)) = day("from").zip(day("to")) else {
        return Ok(refused(DAYS));
    };
    let bucket = match query.get("granularity") {
        None | Some("daily") => None,
        Some("weekly") => Some("week"),
        Some("monthly") => Some("month"),
        Some(_) => return Ok(refused(GRANULARITY)),
    };
    let sample = policy::minimum_sample(db, &now()).await?;
    let sales = Sales {
        currency,
        from,
        to,
        bucket,
    };
    let items = sold(db, product, sales, sample).await?;
    let control = HeaderValue::from_static("public, max-age=60, stale-while-revalidate=300");
    Ok(cached(Answer::ok(json!({ "items": items })), control))
}

/// A median of fewer trades than `sample` is left out.
pub async fn sold(
    db: &Pool,
    product: Product<'_>,
    sales: Sales<'_>,
    sample: i64,
) -> Result<Vec<Row>, Failed> {
    let mut of = vec![
        Bind::Text(product.item),
        Bind::Text(product.id),
        Bind::Text(sales.from),
        Bind::Text(sales.to),
        Bind::Whole(sample),
        Bind::Text(sales.currency),
    ];
    let sql = match sales.bucket {
        Some(bucket) => {
            of.push(Bind::Text(bucket));
            BUCKETS
        }
        None => DAILY,
    };
    rows::all(db, sql, &of).await
}

/// `GET /market-rollups/{catalogItemId}/{productId}/stats`
pub async fn stats(db: &Pool, product: Product<'_>) -> Result<Answer, Failed> {
    let now = now();
    let sample = policy::minimum_sample(db, &now).await?;
    let display = policy::display(db, &now).await?;
    let (aggregates, state) = snapshot(db, product).await?;
    let stats = json!({
        "aggregates": aggregates,
        "marketState": state,
        "statHygiene": { "minimumTradeSample": sample },
        "displayPolicy": { "showVerifiedMarkers": display.has_markers },
    });
    let control = HeaderValue::from_static("public, max-age=30, stale-while-revalidate=120");
    Ok(cached(Answer::ok(stats), control))
}

/// What a product sold for of late, one for each currency, and its listings and offers on the last
/// day that was closed.
pub async fn snapshot(
    db: &Pool,
    product: Product<'_>,
) -> Result<(Vec<Row>, Option<Value>), Failed> {
    let of = [Bind::Text(product.item), Bind::Text(product.id)];
    let aggregates = rows::all(db, AGGREGATES, &of).await?;
    let state = rows::all(db, STATE, &of).await?.pop();
    Ok((aggregates, state.map(Value::Object)))
}

fn is_currency(text: &str) -> bool {
    text.len() == 3 && text.bytes().all(|byte| byte.is_ascii_uppercase())
}

/// As it is written. PostgreSQL refuses what is no day of the calendar.
fn is_day(text: &str) -> bool {
    text.len() == 10
        && text.bytes().enumerate().all(|(at, byte)| match at {
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_currency_and_a_day_are_written_one_way() {
        assert!(is_currency("USD"));
        for text in ["", "US", "USDT", "usd", "US1", "\u{c4}B"] {
            assert!(!is_currency(text), "{text}");
        }
        assert!(is_day("2026-02-30"));
        for text in [
            "",
            "2026-2-28",
            "2026/02/28",
            "2026-02-28 ",
            "+026-02-28",
            "\u{661}026-02-28",
        ] {
            assert!(!is_day(text), "{text}");
        }
    }
}
